import { expect, it } from 'vitest';
import { createEtaConfig, etaConfig } from '../../src/eta/config.ts';
import {
  effectiveRiderSpeed,
  estimateDelivery,
  etaChanged,
  type EtaInput,
} from '../../src/eta/estimate.ts';

const input: EtaInput = {
  status: 'PLACED',
  payment: 'SUCCEEDED',
  now: '2026-01-01T00:10:00.000Z',
  createdAt: '2026-01-01T00:08:00Z',
  paidAt: '2026-01-01T00:09:30Z',
  acceptedAt: '2026-01-01T00:10:00Z',
  readyAt: '2026-01-01T00:10:00Z',
  assignedAt: null,
  pickedUpAt: undefined,
  deliveredAt: undefined,
  deliveryMeters: 1000,
  riderLegMeters: null,
  gps: 'MISSING',
  movementAt: null,
  speedMps: null,
  speedSamples: 0,
  multipleAssignments: false,
};
const assigned: EtaInput = {
  ...input,
  status: 'READY',
  assignedAt: input.now,
  gps: 'FRESH',
  riderLegMeters: 500,
  movementAt: input.now,
  speedMps: 6,
  speedSamples: 2,
};

it('waits for payment and uses the real settlement time for paid PLACED', () => {
  expect(estimateDelivery({ ...input, payment: 'PENDING' })).toMatchObject({
    stage: 'AWAITING_PAYMENT',
    method: 'UNAVAILABLE',
    remaining_seconds: null,
    estimated_arrival_at: null,
  });
  expect(estimateDelivery(input)).toMatchObject({
    stage: 'AWAITING_ACCEPTANCE',
    confidence: 'LOW',
    remaining_seconds: 1095,
    estimated_arrival_at: '2026-01-01T00:28:15.000Z',
  });
  expect(estimateDelivery({ ...input, paidAt: null }).reason).toBe(
    'MISSING_EVIDENCE',
  );
  expect(
    estimateDelivery({ ...input, now: '2026-01-01T00:11:00Z' }).reason,
  ).toBe('ACCEPTANCE_DELAY');
});

it('counts down from acceptance and stops making a preparation promise at its deadline', () => {
  const preparing = { ...input, status: 'ACCEPTED' } as const;
  expect(estimateDelivery(preparing)).toMatchObject({
    stage: 'PREPARING',
    remaining_seconds: 1035,
  });
  expect(
    estimateDelivery({ ...preparing, now: '2026-01-01T00:12:00Z' })
      .remaining_seconds,
  ).toBe(915);
  expect(
    estimateDelivery({ ...preparing, now: '2026-01-01T00:18:00Z' }),
  ).toMatchObject({
    reason: 'PREPARATION_DELAY',
    remaining_seconds: null,
  });
});

it('accounts for real READY wait with a floor and stops after the dispatch deadline', () => {
  const ready = { ...input, status: 'READY' } as const;
  expect(estimateDelivery(ready)).toMatchObject({
    stage: 'AWAITING_RIDER',
    reason: 'DISPATCH_WAIT',
    remaining_seconds: 555,
  });
  expect(
    estimateDelivery({ ...ready, now: '2026-01-01T00:12:45Z' })
      .remaining_seconds,
  ).toBe(495);
  expect(
    estimateDelivery({ ...ready, now: '2026-01-01T00:13:00Z' }).reason,
  ).toBe('DISPATCH_DELAY');
});

it('uses metres per second on a detour-adjusted route and changes legs at pickup', () => {
  // 500 * 1.35 / 6 + 45 + 1000 * 1.35 / 5 + 30 = 457.5 s.
  expect(estimateDelivery(assigned)).toMatchObject({
    stage: 'TO_RESTAURANT',
    remaining_seconds: 465,
    confidence: 'MEDIUM',
  });
  const picked = {
    ...assigned,
    status: 'PICKED_UP',
    deliveryMeters: null,
  } as const;
  expect(estimateDelivery(picked)).toMatchObject({
    stage: 'TO_CUSTOMER',
    remaining_seconds: 150,
  });
  expect(
    estimateDelivery({ ...picked, riderLegMeters: 100 }).remaining_seconds,
  ).toBe(60);
  expect(
    estimateDelivery({ ...picked, riderLegMeters: 900 }).remaining_seconds,
  ).toBe(240);
});

it('degrades missing and stale GPS, using observed speed only with enough evidence', () => {
  expect(estimateDelivery({ ...assigned, gps: 'MISSING' }).reason).toBe(
    'GPS_MISSING',
  );
  expect(estimateDelivery({ ...assigned, gps: 'OFFLINE' })).toMatchObject({
    reason: 'RIDER_OFFLINE',
    remaining_seconds: null,
    confidence: null,
  });
  expect(effectiveRiderSpeed({ ...assigned, speedSamples: 1 })).toMatchObject({
    speedMps: 5,
    source: 'DEFAULT',
  });
  for (const invalid of [0, NaN, Infinity, -1, 80])
    expect(effectiveRiderSpeed({ ...assigned, speedMps: invalid }).source).toBe(
      'DEFAULT',
    );
});

it('widens bounds for shared custody or a rider without recent movement', () => {
  const active = estimateDelivery(assigned);
  const shared = estimateDelivery({ ...assigned, multipleAssignments: true });
  expect(shared).toMatchObject({
    reason: 'MULTIPLE_ASSIGNMENTS',
    confidence: 'LOW',
  });
  expect(shared.upper_seconds! - shared.lower_seconds!).toBeGreaterThan(
    active.upper_seconds! - active.lower_seconds!,
  );
  const stalled = estimateDelivery({
    ...assigned,
    now: '2026-01-01T00:10:25Z',
  });
  expect(stalled).toMatchObject({ reason: 'STALLED', confidence: 'LOW' });
  expect(stalled.remaining_seconds!).toBeGreaterThan(active.remaining_seconds!);
  expect(
    estimateDelivery({ ...assigned, now: '2026-01-01T00:11:30Z' }),
  ).toMatchObject({
    reason: 'STALLED',
    method: 'UNAVAILABLE',
    remaining_seconds: null,
  });
});

it('uses the actual delivery event and explicit cancellation unavailability', () => {
  expect(
    estimateDelivery({
      ...assigned,
      status: 'DELIVERED',
      deliveredAt: '2026-01-01T00:09:57Z',
    }),
  ).toMatchObject({
    stage: 'DELIVERED',
    method: 'ACTUAL',
    remaining_seconds: 0,
    lower_seconds: 0,
    upper_seconds: 0,
    estimated_arrival_at: '2026-01-01T00:09:57.000Z',
  });
  expect(estimateDelivery({ ...assigned, status: 'CANCELLED' })).toMatchObject({
    stage: 'CANCELLED',
    reason: 'ORDER_CANCELLED',
    remaining_seconds: null,
  });
});

it.each([0, 0.001, 111.31949, 20_000_000])(
  'bounds a %s metre leg in integer seconds',
  (meters) => {
    const eta = estimateDelivery({
      ...assigned,
      status: 'PICKED_UP',
      riderLegMeters: meters,
    });
    expect(Number.isInteger(eta.remaining_seconds)).toBe(true);
    expect(eta.lower_seconds).toBeGreaterThanOrEqual(0);
    expect(eta.lower_seconds).toBeLessThanOrEqual(eta.remaining_seconds!);
    expect(eta.upper_seconds).toBeGreaterThanOrEqual(eta.remaining_seconds!);
    expect(Date.parse(eta.estimated_arrival_at!) - Date.parse(input.now)).toBe(
      eta.remaining_seconds! * 1000,
    );
  },
);

it.each([null, -1, Infinity, NaN])(
  'rejects missing or invalid distance %s',
  (meters) => {
    expect(
      estimateDelivery({ ...assigned, riderLegMeters: meters }).reason,
    ).toBe('MISSING_EVIDENCE');
  },
);

it.each([
  { defaultSpeedMps: 0 },
  { defaultSpeedMps: Infinity },
  { detourFactor: 0.99 },
  { detourFactor: NaN },
  { preparationSeconds: -1 },
  { preparationSeconds: 2.5 },
  { dispatchFloorSeconds: 121 },
  { dispatchDeadlineSeconds: 119 },
])('rejects invalid configuration %o', (override) => {
  expect(() => createEtaConfig({ ...etaConfig, ...override })).toThrow(
    RangeError,
  );
});

it('publishes material changes while suppressing recalculation timestamps and small GPS differences', () => {
  const original = estimateDelivery(assigned);
  expect(
    etaChanged(
      original,
      estimateDelivery({ ...assigned, now: '2026-01-01T00:10:01Z' }),
    ),
  ).toBe(false);
  expect(
    etaChanged(
      original,
      estimateDelivery({ ...assigned, riderLegMeters: 502 }),
    ),
  ).toBe(false);
  expect(
    etaChanged(
      original,
      estimateDelivery({ ...assigned, riderLegMeters: 800 }),
    ),
  ).toBe(true);
  expect(
    etaChanged(original, estimateDelivery({ ...assigned, gps: 'OFFLINE' })),
  ).toBe(true);
});

it.each([
  [0, 2, 1, 120],
  [0, 2, 2, 150],
  [0, 1, 1, 75],
  [0, 1, 2, 105],
  [500, 2, 1, 255],
  [1000, 2, 2, 420],
  [1000, 1, 1, 345],
])(
  'uses %i m, %i collections and %i handoffs',
  (meters, pickups, handoffs, expected) => {
    const eta = estimateDelivery({
      ...assigned,
      speedSamples: 0,
      multipleAssignments: true,
      route: { version: 1, meters, pickups, handoffs },
    });
    expect(eta).toMatchObject({
      shared_delivery: true,
      remaining_seconds: expected,
      reason: null,
      confidence: 'LOW',
    });
  },
);
const batched: EtaInput = {
  ...assigned,
  multipleAssignments: true,
  route: { version: 2, meters: 1000, pickups: 1, handoffs: 2 },
};
it('applies observed speed once, then rounds the entire prefix', () => {
  const eta = estimateDelivery(batched);
  expect(eta).toMatchObject({
    remaining_seconds: 330,
    lower_seconds: 120,
    upper_seconds: 540,
  });
  expect(
    estimateDelivery({ ...batched, route: { ...batched.route!, meters: 1001 } })
      .remaining_seconds,
  ).toBe(345);
  expect(
    estimateDelivery({
      ...batched,
      status: 'PICKED_UP',
      route: { ...batched.route!, pickups: 0 },
    }).remaining_seconds,
  ).toBe(285);
});
it('detects a shared estimate even with the same rounded duration', () => {
  const eta = estimateDelivery(batched);
  const { shared_delivery, ...direct } = eta;
  expect(shared_delivery).toBe(true);
  expect(etaChanged(direct, eta)).toBe(true);
  expect(etaChanged(eta, { ...eta, updated_at: '2026-01-01T00:10:01Z' })).toBe(
    false,
  );
});
it('keeps the independent fallback for incomplete or contradictory evidence', () => {
  const direct = estimateDelivery({ ...batched, route: null });
  for (const bad of [
    { meters: NaN },
    { meters: -1 },
    { pickups: 0 },
    { handoffs: 3 },
    { version: 0 },
  ])
    expect(
      estimateDelivery({ ...batched, route: { ...batched.route!, ...bad } }),
    ).toEqual(direct);
  expect(estimateDelivery({ ...batched, multipleAssignments: false })).toEqual(
    estimateDelivery(assigned),
  );
});
it('preserves missing, offline, stalled and terminal precedence', () => {
  for (const change of [
    { gps: 'MISSING' },
    { gps: 'OFFLINE' },
    { status: 'DELIVERED' },
    { status: 'CANCELLED' },
    { movementAt: input.createdAt, assignedAt: input.createdAt },
  ] as const) {
    const eta = estimateDelivery({ ...batched, ...change });
    expect(eta).toEqual(
      estimateDelivery({ ...batched, ...change, route: null }),
    );
    expect(eta.shared_delivery).toBeUndefined();
  }
  expect(
    estimateDelivery({
      ...batched,
      assignedAt: input.createdAt,
      movementAt: input.paidAt,
    }),
  ).toMatchObject({
    reason: 'STALLED',
    remaining_seconds: 675,
    shared_delivery: true,
  });
});
it('keeps later arrivals ordered over seeded distances and service combinations', () => {
  let seed = 8;
  for (let i = 0; i < 300; i++) {
    seed = (seed * 16807) % 2147483647;
    const meters = seed % 10000;
    const first = estimateDelivery({
      ...batched,
      route: { version: 1, meters, pickups: 2, handoffs: 1 },
    });
    const second = estimateDelivery({
      ...batched,
      route: {
        version: 1,
        meters: meters + (seed % 2000),
        pickups: 2,
        handoffs: 2,
      },
    });
    expect(Number.isFinite(first.remaining_seconds)).toBe(true);
    expect(second.remaining_seconds!).toBeGreaterThanOrEqual(
      first.remaining_seconds! + 30,
    );
  }
});
