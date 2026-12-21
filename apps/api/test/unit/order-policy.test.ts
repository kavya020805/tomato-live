import { describe, expect, it } from 'vitest';
import type { Role } from '../../src/identity/model.ts';
import { orderStatuses, type OrderStatus } from '../../src/orders/model.ts';
import { planTransition } from '../../src/orders/policy.ts';

const customer = { id: 'customer', role: 'CUSTOMER' } as const;
const restaurant = { id: 'restaurant', role: 'RESTAURANT' } as const;
const rider = { id: 'rider', role: 'RIDER' } as const;
const admin = { id: 'admin', role: 'ADMIN' } as const;
const assignment = { orderId: 'order', riderId: rider.id, active: true };
const paid = {
  id: 'order',
  customer_id: customer.id,
  restaurant_id: restaurant.id,
  payment_status: 'SUCCEEDED',
} as const;

const legalForward = [
  ['PLACED', 'ACCEPTED'],
  ['ACCEPTED', 'READY'],
  ['READY', 'PICKED_UP'],
  ['PICKED_UP', 'DELIVERED'],
];

describe('order lifecycle', () => {
  it.each(
    orderStatuses.flatMap((from) => orderStatuses.map((to) => ({ from, to }))),
  )('$from → $to', ({ from, to }) => {
    const actor =
      to === 'CANCELLED'
        ? admin
        : to === 'PICKED_UP' || to === 'DELIVERED'
          ? rider
          : restaurant;
    const reason = actor === admin ? 'Kitchen closed' : undefined;
    const change = () =>
      planTransition({ ...paid, status: from }, actor, to, reason, assignment);
    if (from === 'DELIVERED' || from === 'CANCELLED') {
      expect(change).toThrow(
        expect.objectContaining({ code: 'ORDER_ALREADY_TERMINAL' }),
      );
    } else if (
      legalForward.some(([current, next]) => from === current && to === next) ||
      (to === 'CANCELLED' && from !== 'PICKED_UP')
    ) {
      expect(change()).toEqual({
        reason: reason ?? null,
        refundRequired: to === 'CANCELLED',
      });
    } else {
      expect(change).toThrow(
        expect.objectContaining({ code: 'INVALID_ORDER_TRANSITION' }),
      );
    }
  });

  it.each([
    ['PLACED', 'ACCEPTED', 'PENDING'],
    ['PLACED', 'ACCEPTED', 'FAILED'],
    ['ACCEPTED', 'READY', 'PENDING'],
    ['ACCEPTED', 'READY', 'FAILED'],
  ] as const)(
    'rejects %s → %s when payment is %s',
    (status, target, payment_status) => {
      expect(() =>
        planTransition({ ...paid, status, payment_status }, restaurant, target),
      ).toThrow(expect.objectContaining({ code: 'PAYMENT_REQUIRED' }));
    },
  );

  it.each(['READY', 'PICKED_UP'] as const)(
    'checks assignment for a rider at %s',
    (status) => {
      const target = status === 'READY' ? 'PICKED_UP' : 'DELIVERED';
      for (const evidence of [
        undefined,
        { ...assignment, active: false },
        { ...assignment, riderId: 'other' },
        { ...assignment, orderId: 'other' },
      ]) {
        expect(() =>
          planTransition(
            { ...paid, status },
            rider,
            target,
            undefined,
            evidence,
          ),
        ).toThrow(expect.objectContaining({ code: 'ASSIGNMENT_REQUIRED' }));
      }
    },
  );

  it.each([
    ['PLACED', 'ACCEPTED'],
    ['ACCEPTED', 'READY'],
    ['READY', 'PICKED_UP'],
    ['PICKED_UP', 'DELIVERED'],
  ] as const)('denies admin on %s → %s', (status, target) => {
    expect(() => planTransition({ ...paid, status }, admin, target)).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' }),
    );
  });

  it('conceals foreign orders before checking a same-state request', () => {
    for (const actor of [customer, restaurant]) {
      expect(() =>
        planTransition(
          { ...paid, status: 'PLACED' },
          { ...actor, id: 'other' },
          'PLACED',
        ),
      ).toThrow(expect.objectContaining({ code: 'ORDER_NOT_FOUND' }));
    }
  });

  const actors = {
    CUSTOMER: customer,
    RESTAURANT: restaurant,
    ADMIN: admin,
    RIDER: rider,
  };
  const cancellationCases: [Role, OrderStatus, string | null][] = [
    ['CUSTOMER', 'PLACED', null],
    ['CUSTOMER', 'ACCEPTED', 'INVALID_ORDER_TRANSITION'],
    ['RESTAURANT', 'PLACED', null],
    ['RESTAURANT', 'ACCEPTED', null],
    ['RESTAURANT', 'READY', 'INVALID_ORDER_TRANSITION'],
    ['ADMIN', 'READY', null],
    ['ADMIN', 'PICKED_UP', 'INVALID_ORDER_TRANSITION'],
    ['RIDER', 'READY', 'FORBIDDEN'],
  ];
  it.each(cancellationCases)(
    'checks %s cancellation from %s',
    (role, status, error) => {
      const change = () =>
        planTransition(
          { ...paid, status, payment_status: 'PENDING' },
          actors[role],
          'CANCELLED',
          '  Kitchen closed  ',
          assignment,
        );
      if (error)
        expect(change).toThrow(expect.objectContaining({ code: error }));
      else
        expect(change()).toEqual({
          reason: 'Kitchen closed',
          refundRequired: false,
        });
    },
  );

  it.each([undefined, '   ', 'x'.repeat(241), 'invalid\u0000reason', '\ud800'])(
    'requires a valid admin reason (%j)',
    (reason) => {
      expect(() =>
        planTransition(
          { ...paid, status: 'READY' },
          admin,
          'CANCELLED',
          reason,
        ),
      ).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
    },
  );

  it('allows omitted owner reasons and rejects reasons on forward transitions', () => {
    expect(
      planTransition({ ...paid, status: 'PLACED' }, customer, 'CANCELLED')
        .reason,
    ).toBeNull();
    expect(() =>
      planTransition(
        { ...paid, status: 'PLACED' },
        restaurant,
        'ACCEPTED',
        'reason',
      ),
    ).toThrow(expect.objectContaining({ code: 'VALIDATION_ERROR' }));
  });
});
