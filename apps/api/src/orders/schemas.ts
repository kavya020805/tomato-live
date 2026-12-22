import { Type, type Static } from '@sinclair/typebox';
import { etaSchema } from '../eta/schema.ts';
import { uuidSchema } from '../identity/model.ts';
import { orderStatuses, paymentStatuses } from './model.ts';
import { maxReasonLength } from './policy.ts';

const maxItems = 50;
const maxQuantity = 100;
const maxUnitPrice = 1_000_000;
export const maxTotal = 10_000_000;
export const maxKeyLength = 128;
const closed = { additionalProperties: false };
const money = Type.Integer({
  minimum: 1,
  maximum: maxTotal,
  description: 'Integer INR paise',
});
const status = Type.Union(orderStatuses.map((value) => Type.Literal(value)));
const item = Type.Object(
  {
    name: Type.String({ minLength: 1, maxLength: 120 }),
    quantity: Type.Integer({ minimum: 1, maximum: maxQuantity }),
    unit_price: Type.Integer({
      minimum: 1,
      maximum: maxUnitPrice,
      description: 'Integer INR paise',
    }),
  },
  closed,
);

export const createBody = Type.Object(
  {
    restaurant_id: uuidSchema,
    items: Type.Optional(Type.Array(item, { minItems: 1, maxItems })),
    total: Type.Optional(money),
    delivery_location: Type.Optional(
      Type.Object(
        {
          lat: Type.Number({ minimum: -90, maximum: 90 }),
          lng: Type.Number({ minimum: -180, maximum: 180 }),
        },
        closed,
      ),
    ),
  },
  {
    ...closed,
    anyOf: [{ required: ['items'] }, { required: ['total'] }],
    examples: [
      {
        restaurant_id: '914f1782-9a87-4c86-8fa2-383caff1540c',
        items: [{ name: 'Margherita Pizza', quantity: 2, unit_price: 14900 }],
        delivery_location: { lat: 23.0225, lng: 72.5714 },
      },
      {
        restaurant_id: '914f1782-9a87-4c86-8fa2-383caff1540c',
        total: 29800,
      },
    ],
  },
);

export const createHeaders = Type.Object({
  'idempotency-key': Type.String({
    minLength: 1,
    maxLength: maxKeyLength,
    pattern: '^[A-Za-z0-9._~-]+$',
    description:
      'One case-sensitive key per request. Scoped to the customer and retained with the order.',
    examples: ['checkout-42'],
  }),
});

export const statusBody = Type.Object(
  {
    status,
    reason: Type.Optional(
      Type.String({ minLength: 1, maxLength: maxReasonLength }),
    ),
  },
  {
    ...closed,
    examples: [
      { status: 'ACCEPTED' },
      { status: 'CANCELLED', reason: 'Kitchen closed' },
    ],
  },
);

export const orderParams = Type.Object({ id: uuidSchema }, closed);
export const orderQuery = Type.Object({}, closed);

const timestamp = Type.String({ format: 'date-time' });
export const orderResponse = Type.Object(
  {
    id: uuidSchema,
    status,
    total: money,
    rider_id: Type.Optional(uuidSchema),
    restaurant_id: uuidSchema,
    payment_status: Type.Union(
      paymentStatuses.map((value) => Type.Literal(value)),
    ),
    currency: Type.Literal('INR'),
    items: Type.Array(item, { maxItems }),
    created_at: timestamp,
    updated_at: timestamp,
    refund_required: Type.Boolean({
      description: 'A refund review is owed for a paid cancellation.',
    }),
  },
  closed,
);

export type CreateBody = Static<typeof createBody>;
export type OrderResponse = Static<typeof orderResponse>;
export const orderReadResponse = Type.Object(
  { ...orderResponse.properties, eta: Type.Optional(etaSchema) },
  closed,
);
