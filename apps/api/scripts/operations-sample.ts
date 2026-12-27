import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import type { Coordinates } from '../src/identity/actors.ts';
import type { OrderStatus } from '../src/orders/model.ts';
import { classify } from '../src/support/delay.ts';
import { footprint } from '../src/surge/geometry.ts';
import { aggregate, type Rider, type Waiting } from '../src/surge/policy.ts';
import { facts } from '../test/support/facts.ts';

/**
 * The sample of the operations page. Everything in it is invented here. The
 * real pressure and delay rules then judge it, so the page shows what they
 * would say about such an evening. It reads no database and no server.
 */
const capacity = 2;
type Options = Parameters<typeof facts>[2];

/** The middle of the zone around a place, so its orders share one zone. */
const zoneAt = (place: Coordinates) =>
  footprint(
    aggregate([{ ...place, id: '', due: true, seconds: 0 }], []).zones[0]!
      .zone_id,
  ).center;
const near = ({ lat, lng }: Coordinates, i: number): Coordinates => ({
  lat: lat + ((i % 3) - 1) * 0.0008,
  lng: lng + ((i % 2) * 2 - 1) * 0.0006,
});

const places = [
  // Seconds each order waits, and the taken slots of each rider close by.
  {
    at: { lat: 23.038, lng: 72.512 },
    waits: [210, 150, 95, 60, 20],
    riders: [1, 2],
  },
  { at: { lat: 23.012, lng: 72.562 }, waits: [130, 70, 30], riders: [1] },
  { at: { lat: 23.058, lng: 72.588 }, waits: [55, 15], riders: [0, 2] },
  { at: { lat: 23.03, lng: 72.61 }, waits: [10], riders: [1, 0] },
  // Free riders where nobody waits.
  { at: { lat: 23.07, lng: 72.53 }, waits: [], riders: [0, 0] },
];
const others: [OrderStatus, number, Options][] = [
  ['PLACED', 75, { pending: true }],
  ['PLACED', 40, {}],
  ['PLACED', 140, {}],
  ['ACCEPTED', 180, {}],
  ['ACCEPTED', 320, {}],
  ['ACCEPTED', 560, {}],
];
const deliveries: [OrderStatus, number, Options][] = [
  ['READY', 50, { assigned: true }],
  ['READY', 85, { assigned: true }],
  ['READY', 190, { assigned: true }],
  ['PICKED_UP', 120, { assigned: true }],
  ['PICKED_UP', 200, { assigned: true }],
  ['PICKED_UP', 260, { assigned: true }],
  ['PICKED_UP', 240, { assigned: true, stationary: 40 }],
  // Its rider stopped reporting and is therefore not among those online.
  ['PICKED_UP', 310, { assigned: true, stale: 95 }],
];

export function buildSample() {
  const waiting: Waiting[] = [];
  const riders: Rider[] = [];
  for (const { at, waits, riders: taken } of places) {
    const middle = zoneAt(at);
    waits.forEach((seconds, i) =>
      waiting.push({ ...near(middle, i), id: '', due: true, seconds }),
    );
    taken.forEach((occupied, i) =>
      riders.push({ ...near(middle, i), capacity, occupied }),
    );
  }
  const orders = [
    ...waiting.map(({ seconds }): [OrderStatus, number, Options] => [
      'READY',
      seconds,
      // An offer lasts 30 seconds before the next rider is asked.
      { expired: Math.min(3, Math.floor(seconds / 60)) },
    ]),
    ...others,
    ...deliveries,
  ];
  const items = orders.map(([status, seconds, options], i) => {
    const evidence = facts(status, seconds, options);
    return {
      order_id: `SIM-${String(i + 1).padStart(4, '0')}`,
      status,
      ...classify(evidence),
      eta_available: evidence.eta.method === 'GEOGRAPHIC_ESTIMATE',
    };
  });
  const as_of = '2026-01-01T00:00:00.000Z';
  const { zones, ...totals } = aggregate(waiting, riders);
  const round = ({ lat, lng }: Coordinates) => ({
    lat: Number(lat.toFixed(5)),
    lng: Number(lng.toFixed(5)),
  });
  const holding = (test: (occupied: number) => boolean) =>
    riders.filter(({ occupied }) => test(occupied)).length;
  return {
    synthetic: true,
    pressure: {
      enabled: true,
      as_of,
      snapshot_age_seconds: 0,
      total_waiting_orders: totals.total_waiting_orders,
      unique_available_slots: totals.unique_available_slots,
      online_riders: totals.online_riders,
      zones: zones.map((zone) => {
        const { center, polygon } = footprint(zone.zone_id);
        return {
          ...zone,
          center: round(center),
          polygon: polygon.map(round),
        };
      }),
      next_after: null,
    },
    delays: {
      items,
      page_counts: Array.from(
        Map.groupBy(items, ({ code }) => code),
        ([code, all]) => ({ code, count: all.length }),
      ),
      next_after: null,
      as_of,
    },
    deliveries: {
      to_restaurant: deliveries.filter(([status]) => status === 'READY').length,
      to_customer: deliveries.filter(([status]) => status === 'PICKED_UP')
        .length,
    },
    fleet: {
      free: holding((n) => n === 0),
      partly: holding((n) => n > 0 && n < capacity),
      full: holding((n) => n === capacity),
      silent: 1,
    },
  };
}

export const samplePath = new URL(
  '../../web/src/operations/sample.json',
  import.meta.url,
);

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href)
  await writeFile(samplePath, JSON.stringify(buildSample(), null, 2) + '\n');
