import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compactReferenceEnums,
  dereference,
  hasRequiredFields,
  inputSchemasFromOpenApi,
  routeKey,
  webhookEventsFromOpenApi,
} from './openapi.mts';

const components = {
  schemas: {
    QuoteIn: { type: 'object', properties: { quote_id: { type: 'string' } }, required: ['quote_id'] },
    PatchIn: { type: 'object', properties: { name: { type: 'string' } } },
    Refined: { allOf: [{ $ref: '#/components/schemas/QuoteIn' }] },
    Node: { type: 'object', properties: { child: { $ref: '#/components/schemas/Node' } } },
    PayoutEvent: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
};

function jsonBody(schema: unknown, extra: Record<string, unknown> = {}) {
  return { ...extra, content: { 'application/json': { schema } } };
}

test('dereference inlines refs and cuts cycles to {}', () => {
  assert.deepEqual(dereference({ $ref: '#/components/schemas/Node' }, components.schemas), {
    type: 'object',
    properties: { child: {} },
  });
  assert.deepEqual(dereference({ $ref: '#/components/schemas/Missing' }, components.schemas), {});
});

test('hasRequiredFields looks at required and allOf branches', () => {
  assert.equal(hasRequiredFields({ required: ['a'] }), true);
  assert.equal(hasRequiredFields({ required: [] }), false);
  assert.equal(hasRequiredFields({ allOf: [{}, { required: ['a'] }] }), true);
  assert.equal(hasRequiredFields(null), false);
});

test('inputSchemasFromOpenApi keeps integer types, examples and the instance param as the spec has them', () => {
  const inputSchemas = inputSchemasFromOpenApi({
    components,
    paths: {
      '/v1/instances/{instance_id}/quotes': {
        post: {
          parameters: [
            { name: 'instance_id', in: 'path', required: true, schema: { type: 'string', example: 'in_000000000000' } },
            { name: 'Idempotency-Key', in: 'header', schema: { type: 'string', example: 'key_1' } },
          ],
          requestBody: jsonBody(
            { type: 'object', properties: { request_amount: { type: 'integer', example: 1000 } }, required: ['request_amount'] },
            { description: 'Create a new quote' },
          ),
        },
      },
    },
  });

  // The body's own description is not copied in, as on the hosted server.
  assert.deepEqual(inputSchemas.get(routeKey('post', '/v1/instances/{instance_id}/quotes')), {
    type: 'object',
    properties: {
      instance_id: { type: 'string', example: 'in_000000000000' },
      'Idempotency-Key': { type: 'string', example: 'key_1' },
      requestBody: {
        type: 'object',
        properties: { request_amount: { type: 'integer', example: 1000 } },
        required: ['request_amount'],
      },
    },
    required: ['instance_id', 'requestBody'],
  });
});

test('inputSchemasFromOpenApi requires a body that has required fields or the spec flag', () => {
  const inputSchemas = inputSchemasFromOpenApi({
    components,
    paths: {
      '/v1/refined': { post: { requestBody: jsonBody({ $ref: '#/components/schemas/Refined' }) } },
      '/v1/patch': { patch: { requestBody: jsonBody({ $ref: '#/components/schemas/PatchIn' }) } },
      '/v1/flagged': { put: { requestBody: jsonBody({ type: 'object' }, { required: true }) } },
    },
  });

  assert.deepEqual(inputSchemas.get(routeKey('post', '/v1/refined'))?.required, ['requestBody']);
  assert.equal(inputSchemas.get(routeKey('patch', '/v1/patch'))?.required, undefined);
  assert.deepEqual(inputSchemas.get(routeKey('put', '/v1/flagged'))?.required, ['requestBody']);
});

test('inputSchemasFromOpenApi skips x-mcp: false operations and leaves non-JSON bodies out', () => {
  const inputSchemas = inputSchemasFromOpenApi({
    components,
    paths: {
      '/v1/upload': { post: { 'x-mcp': false, requestBody: { content: { 'multipart/form-data': { schema: { type: 'object' } } } } } },
      '/v1/notes': { post: { requestBody: { content: { 'text/plain': { schema: { type: 'string' } } } } } },
      '/v1/list': { get: {} },
    },
  });

  assert.equal(inputSchemas.has(routeKey('post', '/v1/upload')), false);
  assert.deepEqual(inputSchemas.get(routeKey('post', '/v1/notes')), { type: 'object', properties: {} });
  assert.deepEqual(inputSchemas.get(routeKey('get', '/v1/list')), { type: 'object', properties: {} });
});

test('webhookEventsFromOpenApi sorts events and resolves payloads', () => {
  const events = webhookEventsFromOpenApi({
    components,
    webhooks: {
      'payout.update': {
        post: {
          requestBody: { description: 'Update payout from blindpay', ...jsonBody({ type: 'object' }) },
        },
      },
      'payout.complete': {
        post: {
          requestBody: jsonBody({ $ref: '#/components/schemas/PayoutEvent' }),
          responses: { '200': { description: 'Payout completed' } },
        },
      },
      'tos.accept': {},
    },
  });

  assert.deepEqual(
    events.map((e) => [e.event, e.description, e.uri]),
    [
      ['payout.complete', 'Payout completed', 'blindpay://webhooks/events/payout.complete'],
      ['payout.update', 'Update payout from blindpay', 'blindpay://webhooks/events/payout.update'],
      ['tos.accept', 'tos.accept', 'blindpay://webhooks/events/tos.accept'],
    ],
  );
  assert.deepEqual(events[0].payloadSchema, components.schemas.PayoutEvent);
  assert.deepEqual(events[2].payloadSchema, {});
});

const largeEnum = (prefix: string, count = 120) => Array.from({ length: count }, (_, i) => `${prefix}_${i}`);

test('compactReferenceEnums strips explicit large reference enums across nested schemas and preserves metadata', () => {
  const schema = {
    type: 'object',
    properties: {
      requestBody: {
        allOf: [
          {
            type: 'object',
            properties: {
              swift_payment_code: { type: ['string', 'null'], enum: largeEnum('ae_swift'), example: 'bh_swift_afl' },
              business_industry: {
                type: ['string', 'null'],
                description: 'Business NAICS.',
                enum: largeEnum('naics'),
                example: '541511',
              },
              country: { type: 'string', enum: largeEnum('cc'), example: 'US' },
              owners: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id_doc_country: { type: 'string', enum: largeEnum('cc'), example: 'BR' },
                  },
                },
              },
              network: { type: 'string', enum: ['base', 'polygon', 'solana'], example: 'base' },
              future_large_enum: {
                type: 'string',
                enum: largeEnum('v', 150),
              },
            },
          },
        ],
      },
    },
  };

  const result = compactReferenceEnums(schema) as any;
  const props = result.properties.requestBody.allOf[0].properties;

  assert.deepEqual(props.swift_payment_code, {
    type: ['string', 'null'],
    example: 'bh_swift_afl',
    description:
      'SWIFT purpose-of-payment code. Call GetV1AvailableBankDetails with rail "international_swift" for the labeled list.',
  });
  assert.deepEqual(props.business_industry, {
    type: ['string', 'null'],
    example: '541511',
    description: 'Business NAICS. 6-digit NAICS industry code. Call GetV1AvailableNaics for the labeled list.',
  });
  assert.deepEqual(props.country, {
    type: 'string',
    example: 'US',
    description: 'ISO 3166-1 alpha-2 country code (e.g. US, BR, DE).',
  });
  assert.deepEqual(props.owners.items.properties.id_doc_country, {
    type: 'string',
    example: 'BR',
    description: 'ISO 3166-1 alpha-2 country code (e.g. US, BR, DE).',
  });
  // Non-target enums are untouched regardless of size.
  assert.deepEqual(props.network.enum, ['base', 'polygon', 'solana']);
  assert.equal(props.future_large_enum.enum.length, 150);
});

test('compactReferenceEnums leaves target fields unchanged when enum is absent or a small subset', () => {
  const schema = {
    type: 'object',
    properties: {
      country: { type: 'string' },
      id_doc_country: { type: 'string', enum: ['US', 'CA'] },
    },
  };
  assert.deepEqual(compactReferenceEnums(schema), schema);
});

test('inputSchemasFromOpenApi applies compactReferenceEnums to operation schemas', () => {
  const inputSchemas = inputSchemasFromOpenApi({
    components: {},
    paths: {
      '/v1/instances/{instance_id}/customers': {
        post: {
          requestBody: jsonBody({
            type: 'object',
            properties: {
              country: { type: 'string', enum: largeEnum('cc'), example: 'US' },
              type: { type: 'string', enum: ['individual', 'business'] },
            },
            required: ['country', 'type'],
          }),
        },
      },
    },
  });

  const body = inputSchemas.get(routeKey('post', '/v1/instances/{instance_id}/customers'))?.properties
    .requestBody as any;
  assert.equal('enum' in body.properties.country, false);
  assert.match(body.properties.country.description, /ISO 3166-1 alpha-2/);
  assert.deepEqual(body.properties.type.enum, ['individual', 'business']);
});
