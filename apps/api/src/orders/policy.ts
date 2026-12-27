import type { Actor, Role } from '../identity/model.ts';
import type { OrderStatus, PaymentStatus } from './model.ts';

const errors = {
  ORDER_NOT_FOUND: [404, 'Order not found.'],
  RESTAURANT_NOT_FOUND: [404, 'An active restaurant was not found.'],
  FORBIDDEN: [403, 'Access is forbidden.'],
  ASSIGNMENT_REQUIRED: [403, 'A verified active assignment is required.'],
  IDEMPOTENCY_CONFLICT: [
    409,
    'The key was already used for a different request.',
  ],
  PAYMENT_REQUIRED: [409, 'Successful payment is required.'],
  INVALID_ORDER_TRANSITION: [409, 'The requested order transition is invalid.'],
  ORDER_ALREADY_TERMINAL: [409, 'The order is already terminal.'],
  DEMO_ORDER_LIMIT: [409, 'This demonstration has reached its order limit.'],
  VALIDATION_ERROR: [400, 'The request is invalid.'],
} as const;

export class OrderError extends Error {
  readonly code: keyof typeof errors;
  readonly statusCode: number;

  constructor(code: keyof typeof errors, message: string = errors[code][1]) {
    super(message);
    this.code = code;
    this.statusCode = errors[code][0];
  }
}

type Principal = Pick<Actor, 'id' | 'role'>;
interface OrderState {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
}

// Reads resolve this in the order snapshot. Writes resolve it after locking the order.
interface Assignment {
  orderId: string;
  riderId: string;
  active: boolean;
}

const forward: Partial<
  Record<OrderStatus, { target: OrderStatus; role: Role }>
> = {
  PLACED: { target: 'ACCEPTED', role: 'RESTAURANT' },
  ACCEPTED: { target: 'READY', role: 'RESTAURANT' },
  READY: { target: 'PICKED_UP', role: 'RIDER' },
  PICKED_UP: { target: 'DELIVERED', role: 'RIDER' },
};

const cancellable: Record<Role, readonly OrderStatus[]> = {
  CUSTOMER: ['PLACED'],
  RESTAURANT: ['PLACED', 'ACCEPTED'],
  ADMIN: ['PLACED', 'ACCEPTED', 'READY'],
  RIDER: [],
};

export const maxReasonLength = 240;

export function requireOrderAccess(
  order: OrderState,
  actor: Principal,
  assignment?: Assignment,
) {
  switch (actor.role) {
    case 'CUSTOMER':
      if (order.customer_id !== actor.id)
        throw new OrderError('ORDER_NOT_FOUND');
      break;
    case 'RESTAURANT':
      if (order.restaurant_id !== actor.id)
        throw new OrderError('ORDER_NOT_FOUND');
      break;
    case 'RIDER':
      if (
        !assignment?.active ||
        assignment.riderId !== actor.id ||
        assignment.orderId !== order.id
      )
        throw new OrderError('ASSIGNMENT_REQUIRED');
      break;
    case 'ADMIN':
      break;
  }
}

export function planTransition(
  order: OrderState,
  actor: Principal,
  target: OrderStatus,
  reason?: string,
  assignment?: Assignment,
) {
  requireOrderAccess(order, actor, assignment);
  if (reason !== undefined && target !== 'CANCELLED')
    throw new OrderError(
      'VALIDATION_ERROR',
      'A reason is only accepted for cancellation.',
    );
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED')
    throw new OrderError('ORDER_ALREADY_TERMINAL');

  if (target === 'CANCELLED') {
    if (actor.role === 'RIDER') throw new OrderError('FORBIDDEN');
    if (!cancellable[actor.role].includes(order.status))
      throw new OrderError('INVALID_ORDER_TRANSITION');
    const trimmed = reason?.trim();
    if (
      (actor.role === 'ADMIN' && reason === undefined) ||
      (reason !== undefined &&
        (!trimmed ||
          [...reason].length > maxReasonLength ||
          hasControlCharacters(reason) ||
          !reason.isWellFormed()))
    )
      throw new OrderError(
        'VALIDATION_ERROR',
        'Supply a meaningful cancellation reason of up to 240 characters.',
      );
    return {
      reason: trimmed ?? null,
      refundRequired: order.payment_status === 'SUCCEEDED',
    };
  }

  const transition = forward[order.status];
  if (transition?.target !== target)
    throw new OrderError('INVALID_ORDER_TRANSITION');
  if (actor.role !== transition.role) throw new OrderError('FORBIDDEN');
  if (transition.role === 'RESTAURANT' && order.payment_status !== 'SUCCEEDED')
    throw new OrderError('PAYMENT_REQUIRED');
  return { reason: null, refundRequired: false };
}

export function hasControlCharacters(value: string) {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || (code >= 127 && code <= 159);
  });
}
