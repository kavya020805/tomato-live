import type { Generated } from 'kysely';

export interface PaymentTables {
  payment_events: {
    event_id: string;
    order_id: string;
    event_type: 'payment.succeeded';
    amount: number;
    after_cancellation: boolean;
    processed_at: Generated<Date>;
  };
}

const errors = {
  INVALID_PAYMENT_SIGNATURE: [401, 'Payment authentication failed.'],
  VALIDATION_ERROR: [400, 'The request is invalid.'],
  ORDER_NOT_FOUND: [404, 'Order not found.'],
  PAYMENT_AMOUNT_MISMATCH: [409, 'Payment amount does not match the order.'],
  PAYMENT_EVENT_REPLAYED: [409, 'Payment event already processed.'],
  PAYMENT_EVENT_CONFLICT: [409, 'Payment event ID is already in use.'],
  ORDER_ALREADY_PAID: [409, 'The order is already paid.'],
} as const;

export class PaymentError extends Error {
  readonly code: keyof typeof errors;
  readonly statusCode: number;
  constructor(code: keyof typeof errors) {
    super(errors[code][1]);
    this.code = code;
    this.statusCode = errors[code][0];
  }
}
