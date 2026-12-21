import { Type, type Static } from '@sinclair/typebox';
import { errorResponse } from '../http-errors.ts';
import { maxTotal } from '../orders/schemas.ts';

const closed = { additionalProperties: false };
const body = Type.Object(
  {
    id: Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$',
      description:
        'Case-sensitive provider event ID without whitespace or controls',
    }),
    type: Type.Literal('payment.succeeded'),
    data: Type.Object(
      {
        order_id: Type.String({ format: 'uuid', minLength: 36, maxLength: 36 }),
        amount: Type.Integer({
          minimum: 1,
          maximum: maxTotal,
          description: 'Integer INR paise, decimal digits only',
        }),
      },
      closed,
    ),
  },
  {
    ...closed,
    examples: [
      {
        id: 'evt_example_001',
        type: 'payment.succeeded',
        data: {
          order_id: '914f1782-9a87-4c86-8fa2-383caff1540c',
          amount: 29800,
        },
      },
    ],
  },
);
export type PaymentEvent = Static<typeof body>;

export const webhookSchema = {
  tags: ['Payments'],
  summary: 'Settle one signed payment without changing order status',
  description:
    'Send up to 8 KiB of UTF-8 JSON. Sign the Unix timestamp, a period and the original bytes with HMAC-SHA256. Clock skew up to 300 seconds by default, inclusive. A cancelled order stays cancelled and requires refund review. Returns 401 for failed authentication, 404 for unknown orders and 409 for PAYMENT_EVENT_REPLAYED, PAYMENT_EVENT_CONFLICT, ORDER_ALREADY_PAID or PAYMENT_AMOUNT_MISMATCH.',
  security: [],
  headers: Type.Object({
    'x-signature': Type.String({
      description:
        'X-Signature: t=<Unix seconds>,v1=<64 hex digits>. Send exactly once.',
    }),
  }),
  body,
  response: {
    200: Type.Object({ payment_status: Type.Literal('SUCCEEDED') }),
    400: errorResponse,
    401: errorResponse,
    404: errorResponse,
    409: errorResponse,
    413: errorResponse,
    415: errorResponse,
    500: errorResponse,
  },
};
