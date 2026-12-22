import type { Generated } from 'kysely';

export const orderStatuses = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof orderStatuses)[number];

export const paymentStatuses = ['PENDING', 'SUCCEEDED', 'FAILED'] as const;
export type PaymentStatus = (typeof paymentStatuses)[number];

export interface OrderTables {
  orders: {
    id: string;
    customer_id: string;
    restaurant_id: string;
    status: Generated<OrderStatus>;
    payment_status: Generated<PaymentStatus>;
    total: number;
    currency: Generated<'INR'>;
    pickup_location: string;
    delivery_location: string;
    created_at: Generated<Date>;
    updated_at: Generated<Date>;
    version: Generated<number>;
    refund_required: Generated<boolean>;
  };
  order_items: {
    order_id: string;
    position: number;
    name: string;
    quantity: number;
    unit_price: number;
  };
  order_events: {
    order_id: string;
    sequence: number;
    previous_status: OrderStatus | null;
    status: OrderStatus;
    actor_id: string;
    occurred_at: Date;
    reason: string | null;
  };
  order_creation_keys: {
    customer_id: string;
    idempotency_key: string;
    request_digest: Buffer;
    order_id: string;
  };
  dispatch_requests: {
    order_id: string;
    ready_sequence: number;
    created_at: Date;
    next_attempt_at: Generated<Date>;
    misses: Generated<number>;
    assigned_at: Generated<Date | null>;
    invalidated_at: Date | null;
  };
}
