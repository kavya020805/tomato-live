import { expect, it } from 'vitest';
import { nearbyQuery } from '../../src/location/search.ts';

it.each([
  { limit: 0 },
  { limit: 1.1 },
  { limit: 101 },
  { limit: NaN },
  { radiusMeters: 0 },
  { radiusMeters: -10 },
  { radiusMeters: 50_001 },
  { radiusMeters: NaN },
  { pickup: { lat: Infinity, lng: 0 } },
  { pickup: { lat: -91, lng: 0 } },
  { pickup: { lat: 0, lng: 181 } },
  { pickup: { lat: 0, lng: NaN } },
])('rejects invalid search before execution %o', (overrides) => {
  expect(() =>
    nearbyQuery({
      pickup: { lat: 0, lng: 0 },
      radiusMeters: 1000,
      limit: 10,
      ...overrides,
    }),
  ).toThrow(RangeError);
});

it('accepts search limits and geographic extremes', () => {
  expect(() =>
    nearbyQuery({
      pickup: { lat: 90, lng: -180 },
      radiusMeters: 50_000,
      limit: 100,
    }),
  ).not.toThrow();
});
