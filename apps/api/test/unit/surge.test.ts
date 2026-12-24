import { expect, it } from 'vitest';
import {
  aggregate,
  available,
  fresh,
  pressure,
} from '../../src/surge/policy.ts';
import { dispatchConfig } from '../../src/config.ts';

it.each([
  [0, 0, 'NORMAL', 0],
  [1, 0, 'NORMAL', 0],
  [1, 1, 'NORMAL', 0],
  [2, 3, 'NORMAL', 0],
  [2, 2, 'ELEVATED', 5],
  [3, 2, 'ELEVATED', 5],
  [4, 2, 'HIGH', 15],
  [7, 2, 'HIGH', 15],
  [8, 2, 'CRITICAL', 30],
  [100, 1, 'CRITICAL', 30],
  [5, 0, 'CRITICAL', 0],
] as const)(
  'classifies %i orders for %i slots',
  (waiting, slots, level, boost) => {
    expect(pressure(waiting, slots)).toEqual({
      level,
      no_supply: slots === 0,
      pressure_ratio: waiting / Math.max(1, slots),
      priority_boost_seconds: boost,
    });
  },
);
it('counts remaining capacity and validates input', () => {
  expect([available(2, 1), available(100, 10), available(1, 2)]).toEqual([
    1, 90, 0,
  ]);
  for (const n of [-1, NaN, Infinity, 0.5, Number.MAX_VALUE]) {
    expect(() => pressure(n, 1)).toThrow();
    expect(() => pressure(1, n)).toThrow();
    expect(() => available(n, 1)).toThrow();
    expect(() => available(2, n)).toThrow();
  }
});
it('keeps pressure monotone and bounded over seeded samples', () => {
  let seed = 9;
  const sample = () => (seed = (seed * 16807) % 2147483647) % 1000;
  for (let i = 0; i < 1000; i++) {
    const waiting = sample(),
      slots = sample();
    const p = pressure(waiting, slots);
    expect(p.pressure_ratio).toBeLessThanOrEqual(
      pressure(waiting + 1, slots).pressure_ratio,
    );
    expect(p.pressure_ratio).toBeGreaterThanOrEqual(
      pressure(waiting, slots + 1).pressure_ratio,
    );
    expect(p.priority_boost_seconds).toBeLessThanOrEqual(30);
    expect(Number.isFinite(p.pressure_ratio)).toBe(true);
  }
});
it.each([
  [0, -0.001, 0.001],
  [0, 179.999, -179.999],
  [89.999, 90, -90],
])('shares supply across boundaries at latitude %i', (lat, lng, other) => {
  const order = { lat, lng, id: 'first', due: true, seconds: 2 };
  const result = aggregate(
    [order, { ...order, id: 'second', lng: other, due: false }],
    [
      { lat, lng, capacity: 2, occupied: 1 },
      { lat, lng: other, capacity: 1, occupied: 1 },
    ],
  );
  expect(result.zones).toHaveLength(2);
  expect(result.unique_available_slots).toBe(1);
  for (const z of result.zones)
    expect(z).toMatchObject({ effective_available_slots: 1, online_riders: 2 });
});
it('expires empty observations and rejects a backwards clock', () => {
  const snapshot = { ...aggregate([], []), started: 50, as_of: new Date() };
  expect(fresh(snapshot, 6049)).toBe(snapshot);
  expect(fresh(snapshot, 6050)).toBeUndefined();
  expect(fresh(snapshot, 49)).toBeUndefined();
  expect(fresh(undefined)).toBeUndefined();
});
it('validates both flags and refresh boundaries', () => {
  for (const surge of ['true', 'false'])
    for (const batching of ['true', 'false']) {
      const config = dispatchConfig({
        SURGE_ENABLED: surge,
        BATCHING_ENABLED: batching,
      });
      expect(Boolean(config.surge)).toBe(surge === 'true');
      expect(Boolean(config.batching)).toBe(batching === 'true');
    }
  for (const ms of ['1999', '5001', '3.5', 'NaN'])
    expect(() => dispatchConfig({ SURGE_REFRESH_MS: ms })).toThrow();
  expect(() => dispatchConfig({ SURGE_ENABLED: '1' })).toThrow();
});
