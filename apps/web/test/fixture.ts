import { readFileSync } from 'node:fs';

/** The checked-in recording, freshly parsed so a test may change it. */
export const readDemo = () =>
  JSON.parse(
    readFileSync(
      new URL('../../../docs/replay/demo.json', import.meta.url),
      'utf8',
    ),
  );

const at = (lng: number) => ({ lat: 23, lng });
const observed = { evidence: 'observed' };

/** Two orders, two riders, one shared route and one long silence. */
export const smallRecording = () => ({
  schema: 'tomato-live-replay',
  schema_version: 1,
  kind: 'recorded_simulation',
  notice: 'Recorded simulation.',
  scenario: {
    name: 'test',
    layout: 'mixed',
    seed: 1,
    features: { batching: true, surge: true, rateLimits: true },
    rider_capacity: 2,
  },
  source: {
    run_id: 'run',
    revision: 'unknown',
    recorded_at: '2026-01-01T00:00:00Z',
    reproduce: 'pnpm simulator',
  },
  clock: { duration_ms: 100_000, travel_time_scale: 4, gps_interval_ms: 5000 },
  bounds: { south_west: at(72), north_east: { lat: 23.1, lng: 72.1 } },
  actors: {
    restaurants: [{ alias: 'S001', point: at(72.01) }],
    riders: [
      { alias: 'R001', start: at(72) },
      { alias: 'R002', start: at(72.05) },
    ],
    customers: [{ alias: 'C001' }, { alias: 'C002' }],
  },
  orders: ['1', '2'].map((n) => ({
    alias: `O00${n}`,
    customer: `C00${n}`,
    restaurant: 'S001',
    destination: at(72.02 + Number(n) / 100),
    outcome: 'DELIVERED',
  })),
  metrics: {
    orders: 2,
    delivered: 2,
    cancelled: 0,
    riders_moved: 1,
    confirmed_batches: 1,
    reordered_offers: 0,
    correctness_violations: 0,
    ready_to_offer_p50_ms: 1,
    ready_to_offer_p95_ms: 2,
    acceptance_to_pickup_p50_ms: 3,
    pickup_to_delivery_p50_ms: 4,
  },
  events: [
    { t_ms: 1000, type: 'order_created', order: 'O001' },
    { t_ms: 1000, type: 'rider_moved', rider: 'R001', point: at(72) },
    { t_ms: 1100, type: 'payment_confirmed', order: 'O001' },
    { t_ms: 1200, type: 'order_accepted', order: 'O001' },
    { t_ms: 2000, type: 'order_created', order: 'O002' },
    { t_ms: 3000, type: 'order_ready', order: 'O001' },
    { t_ms: 4000, type: 'offer_observed', order: 'O001', rider: 'R001' },
    {
      t_ms: 4500,
      type: 'surge_snapshot',
      detail: {
        waiting: 1,
        free_slots: 4,
        online_riders: 2,
        levels: { NORMAL: 3, HIGH: 1 },
        delayed_in_page: 0,
      },
    },
    { t_ms: 5000, type: 'assignment_accepted', order: 'O001', rider: 'R001' },
    { t_ms: 6000, type: 'rider_moved', rider: 'R001', point: at(72.001) },
    { t_ms: 7000, type: 'order_ready', order: 'O002' },
    { t_ms: 8000, type: 'assignment_accepted', order: 'O002', rider: 'R001' },
    {
      t_ms: 8001,
      type: 'route_confirmed',
      rider: 'R001',
      detail: {
        version: 1,
        stops: [
          { order: 'O001', type: 'PICKUP' },
          { order: 'O002', type: 'PICKUP' },
          { order: 'O002', type: 'DELIVERY' },
          { order: 'O001', type: 'DELIVERY' },
        ],
      },
    },
    {
      t_ms: 9000,
      type: 'eta_observed',
      order: 'O001',
      detail: {
        stage: 'TO_RESTAURANT',
        method: 'GEOGRAPHIC_ESTIMATE',
        remaining_seconds: 600,
        lower_seconds: 300,
        upper_seconds: 900,
        shared: true,
      },
    },
    { t_ms: 20_000, type: 'order_picked_up', order: 'O001', rider: 'R001' },
    { t_ms: 25_000, type: 'order_picked_up', order: 'O002', rider: 'R001' },
    { t_ms: 46_000, type: 'rider_moved', rider: 'R001', point: at(72.011) },
    { t_ms: 60_000, type: 'order_delivered', order: 'O002', rider: 'R001' },
    { t_ms: 90_000, type: 'order_delivered', order: 'O001', rider: 'R001' },
    { t_ms: 100_000, type: 'run_stopping' },
  ].map((event) => ({ ...observed, ...event })),
});
