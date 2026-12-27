import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { buildSample, samplePath } from '../../scripts/operations-sample.ts';

const text = readFileSync(samplePath, 'utf8');
const sample = JSON.parse(text) as ReturnType<typeof buildSample>;

it('is exactly what the current rules say about the invented evening', () => {
  // After a rule change: node apps/api/scripts/operations-sample.ts
  expect(sample).toEqual(JSON.parse(JSON.stringify(buildSample())));
});

it('contains no identity, person, position of a rider, money or credential', () => {
  expect(sample.synthetic).toBe(true);
  for (const { order_id } of sample.delays.items)
    expect(order_id).toMatch(/^SIM-\d{4}$/);
  expect(text).not.toMatch(
    /[\da-f]{8}-[\da-f]{4}-|eyJ|token|password|customer_id|rider_id|restaurant_id|total"|amount|price|phone|@/i,
  );
  const placed = (value: unknown, path: string): string[] =>
    typeof value === 'object' && value !== null
      ? Object.entries(value).flatMap(([key, inner]) =>
          key === 'lat'
            ? [path]
            : placed(inner, Array.isArray(value) ? path : `${path}.${key}`),
        )
      : [];
  // The only coordinates are the outlines and centres of the zones.
  expect([...new Set(placed(sample, ''))].sort()).toEqual([
    '.pressure.zones.center',
    '.pressure.zones.polygon',
  ]);
});

it('covers every level and agrees with itself', () => {
  const { pressure, delays, deliveries, fleet } = sample;
  expect(pressure.zones.map(({ level }) => level).sort()).toEqual([
    'CRITICAL',
    'ELEVATED',
    'HIGH',
    'NORMAL',
  ]);
  const at = (stage: string) =>
    delays.items.filter((item) => item.stage === stage).length;
  expect(at('AWAITING_RIDER')).toBe(pressure.total_waiting_orders);
  expect(at('TO_RESTAURANT')).toBe(deliveries.to_restaurant);
  expect(at('TO_CUSTOMER')).toBe(deliveries.to_customer);
  expect(fleet.free + fleet.partly + fleet.full).toBe(pressure.online_riders);
  // Every delivery takes one slot. The silent rider holds the last one.
  expect(pressure.online_riders * 2 - pressure.unique_available_slots).toBe(
    deliveries.to_restaurant + deliveries.to_customer - fleet.silent,
  );
  expect(new Set(delays.items.map(({ code }) => code)).size).toBeGreaterThan(8);
});
