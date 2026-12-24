import { expect, it } from 'vitest';
import {
  defaults,
  meters,
  plan,
  remaining,
  type Assignment,
} from '../../src/batching/planner.ts';

const point = (x: number) => ({ lat: 0, lng: x / 111195 });
function order(id: string, pickup: number, delivery: number): Assignment {
  return {
    id,
    pickup: point(pickup),
    delivery: point(delivery),
    onboard: false,
    waitSeconds: 0,
  };
}
const a = order('a', 0, 1000),
  b = order('b', 0, 1100),
  start = point(-100);

it('compares six legal routes against the shorter sequential trip', () => {
  const result = plan(start, a, b);
  expect(result.evaluated.map((r) => r.stops.join(''))).toEqual([
    'PADAPBDB',
    'PAPBDADB',
    'PAPBDBDA',
    'PBDBPADA',
    'PBPADBDA',
    'PBPADADB',
  ]);
  // Equatorial collinear legs are differences in the supplied metre offsets.
  expect(result.evaluated.map((r) => Math.round(r.distance))).toEqual([
    3200, 1200, 1300, 3300, 1300, 1200,
  ]);
  expect(result.selected).toMatchObject({
    stops: ['PA', 'PB', 'DA', 'DB'],
    service: 150,
  });
  expect(result.selected!.duration).toBeCloseTo(474);
  expect(result.selected!.delayA).toBeCloseTo(45);
  expect(result.selected!.delayB).toBeCloseTo(75);
  expect(result.selected!.saving).toBeCloseTo(2000);
  expect(result.selected!.additionalMeters).toBeCloseTo(100);
  expect(plan(start, b, a).selected!.stops).toEqual(['PA', 'PB', 'DB', 'DA']);
});

it('omits completed pickups and counts only outstanding service', () => {
  const onboard = { ...a, onboard: true };
  const result = plan(point(0), onboard, b);
  expect(result.evaluated.map((r) => r.stops.join(''))).toEqual([
    'DAPBDB',
    'PBDADB',
    'PBDBDA',
  ]);
  expect(result.selected).toMatchObject({
    stops: ['PB', 'DA', 'DB'],
    service: 105,
  });
  expect(result.maxA).toBe(90);
  expect(remaining(onboard, { ...b, onboard: true })).toEqual([
    ['DA', 'DB'],
    ['DB', 'DA'],
  ]);
  expect(
    plan(point(0), onboard, order('b', -300, 1100)).selected,
  ).toBeUndefined();
});

it('protects both customers and rejects distant pickups and opposite directions', () => {
  expect(plan(start, a, order('b', 1100, 2000)).evaluated[1]!.reason).toBe(
    'PICKUP_TOO_FAR',
  );
  const opposite = plan(start, a, order('b', 0, -1000));
  expect(opposite.selected).toBeUndefined();
  expect(opposite.evaluated.map((r) => r.reason)).toContain('NEW_ORDER_DELAY');
  expect(opposite.evaluated.map((r) => r.reason)).toContain(
    'EXISTING_ORDER_DELAY',
  );
  expect(plan(start, { ...a, waitSeconds: 480 }, b).maxA).toBe(90);
  expect(plan(start, a, order('b', 100, 1200)).selected).toBeDefined();
});

it('handles zero legs, identical points, very short journeys and geographic boundaries', () => {
  const zero = order('z', 0, 0);
  expect(plan(point(0), zero, zero).evaluated[1]).toMatchObject({
    duration: 150,
    distance: 0,
    reason: 'INSUFFICIENT_SAVINGS',
  });
  expect(
    plan(point(0), order('a', 0, 10), order('b', 0, 15)).selected,
  ).toBeUndefined();
  expect(
    plan(point(0), order('a', 0, 60), order('b', 0, 60)).selected,
  ).toBeDefined();
  expect(
    meters({ lat: 0, lng: 179.999 }, { lat: 0, lng: -179.999 }),
  ).toBeCloseTo(222.39);
  expect(meters({ lat: 90, lng: 0 }, { lat: 90, lng: 180 })).toBeCloseTo(0);
  expect(meters(point(0), { lat: 0, lng: 180 })).toBeCloseTo(20015114.44);
});

it('includes equality on delay, relative and savings limits', () => {
  const short = order('a', 0, 100),
    next = order('b', 0, 100);
  const policy = {
    ...defaults,
    existingSeconds: 45,
    newSeconds: 75,
    detourPercent: 25,
    savingMeters: plan(point(0), short, next).selected!.saving,
  };
  expect(plan(point(0), short, next, policy).selected).toBeDefined();
  for (const change of [
    { detourPercent: 24 },
    { newSeconds: 74 },
    { existingSeconds: 44 },
    { savingMeters: policy.savingMeters + 1 },
  ])
    expect(
      plan(point(0), short, next, { ...policy, ...change }).selected,
    ).toBeUndefined();
  const other = order('b', 100, 1200);
  const pickupMeters = meters(a.pickup, other.pickup);
  expect(
    plan(start, a, other, { ...defaults, pickupMeters }).selected,
  ).toBeDefined();
  expect(
    plan(start, a, other, { ...defaults, pickupMeters: pickupMeters - 1 })
      .selected,
  ).toBeUndefined();
});

it('preserves precedence and feasible bounds over seeded routes', () => {
  let seed = 83;
  const next = () => {
    seed = (seed * 16807) % 2147483647;
    return seed % 3000;
  };
  for (let i = 0; i < 500; i++) {
    const first = { ...order('a', next(), next()), onboard: i % 2 === 0 };
    const result = plan(point(next()), first, order('b', next(), next()));
    expect(result.evaluated).toHaveLength(first.onboard ? 3 : 6);
    for (const { stops } of result.evaluated) {
      expect(new Set(stops).size).toBe(first.onboard ? 3 : 4);
      expect(stops.includes('PA')).toBe(!first.onboard);
      expect(stops.indexOf('PA')).toBeLessThan(stops.indexOf('DA'));
      expect(stops.indexOf('PB')).toBeLessThan(stops.indexOf('DB'));
    }
    if (result.selected) {
      expect(result.selected.saving).toBeGreaterThanOrEqual(100);
      expect(result.selected.delayA).toBeLessThanOrEqual(result.maxA);
      expect(result.selected.delayB).toBeLessThanOrEqual(result.maxB);
      expect(
        result.selected.stops.slice(-2).every((s) => s.startsWith('D')),
      ).toBe(true);
    }
  }
});
