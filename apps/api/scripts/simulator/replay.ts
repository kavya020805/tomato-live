import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { Point } from '../../src/batching/planner.ts';

/**
 * A recorded simulation for the web client. The format is separate from the
 * live API on purpose: `kind` and `schema` must be checked before playback.
 */
export const replaySchemaVersion = 1;

const closed = { additionalProperties: false };
const count = Type.Integer({ minimum: 0 });
const alias = (letter: string) =>
  Type.String({ pattern: `^${letter}[0-9]{3,4}$` });
const point = Type.Object(
  {
    lat: Type.Number({ minimum: -90, maximum: 90 }),
    lng: Type.Number({ minimum: -180, maximum: 180 }),
  },
  closed,
);
const eventTypes = [
  'order_created',
  'payment_confirmed',
  'order_accepted',
  'order_ready',
  'offer_observed',
  'assignment_accepted',
  'route_confirmed',
  'rider_moved',
  'eta_observed',
  'order_picked_up',
  'order_delivered',
  'order_cancelled',
  'surge_snapshot',
  'rate_limited',
  'fault_injected',
  'run_stopping',
] as const;
const event = Type.Object(
  {
    t_ms: count,
    type: Type.Union(eventTypes.map((name) => Type.Literal(name))),
    evidence: Type.Union([Type.Literal('observed'), Type.Literal('simulated')]),
    order: Type.Optional(alias('O')),
    rider: Type.Optional(alias('R')),
    customer: Type.Optional(alias('C')),
    point: Type.Optional(point),
    detail: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  closed,
);

export const replaySchema = Type.Object(
  {
    schema: Type.Literal('tomato-live-replay'),
    schema_version: Type.Literal(replaySchemaVersion),
    kind: Type.Literal('recorded_simulation'),
    notice: Type.String({ minLength: 1 }),
    scenario: Type.Object(
      {
        name: Type.String({ minLength: 1 }),
        layout: Type.String({ minLength: 1 }),
        seed: Type.Integer({ minimum: 1 }),
        features: Type.Object(
          {
            batching: Type.Boolean(),
            surge: Type.Boolean(),
            rateLimits: Type.Boolean(),
          },
          closed,
        ),
        rider_capacity: Type.Integer({ minimum: 1 }),
      },
      closed,
    ),
    source: Type.Object(
      {
        run_id: Type.String({ pattern: '^\\d{8}t\\d{6}-[0-9a-f]{8}$' }),
        revision: Type.String({ pattern: '^([0-9a-f]{40}|unknown)$' }),
        recorded_at: Type.String({ minLength: 1 }),
        reproduce: Type.String({ minLength: 1 }),
      },
      closed,
    ),
    clock: Type.Object(
      {
        unit: Type.Literal('ms'),
        origin: Type.Literal('one_second_before_first_order'),
        measured_with: Type.Literal('client_monotonic'),
        duration_ms: count,
        /** Modelled travel and service seconds per recorded second. */
        travel_time_scale: Type.Number({ minimum: 1 }),
        gps_interval_ms: Type.Integer({ minimum: 1 }),
        /** One in this many reports was kept for each rider. */
        movement_stride: Type.Integer({ minimum: 1 }),
      },
      closed,
    ),
    evidence: Type.Object(
      {
        observed: Type.String({ minLength: 1 }),
        simulated: Type.String({ minLength: 1 }),
        positions: Type.String({ minLength: 1 }),
      },
      closed,
    ),
    bounds: Type.Object({ south_west: point, north_east: point }, closed),
    actors: Type.Object(
      {
        restaurants: Type.Array(
          Type.Object({ alias: alias('S'), point }, closed),
          { minItems: 1 },
        ),
        riders: Type.Array(
          Type.Object({ alias: alias('R'), start: point }, closed),
          { minItems: 1 },
        ),
        customers: Type.Array(Type.Object({ alias: alias('C') }, closed), {
          minItems: 1,
        }),
      },
      closed,
    ),
    orders: Type.Array(
      Type.Object(
        {
          alias: alias('O'),
          customer: alias('C'),
          restaurant: alias('S'),
          destination: point,
          outcome: Type.Union([
            Type.Literal('DELIVERED'),
            Type.Literal('CANCELLED'),
          ]),
        },
        closed,
      ),
      { minItems: 1 },
    ),
    metrics: Type.Object(
      {
        orders: count,
        delivered: count,
        cancelled: count,
        riders_moved: count,
        confirmed_batches: count,
        reordered_offers: count,
        correctness_violations: Type.Literal(0),
        ready_to_offer_p50_ms: Type.Number({ minimum: 0 }),
        ready_to_offer_p95_ms: Type.Number({ minimum: 0 }),
        acceptance_to_pickup_p50_ms: Type.Number({ minimum: 0 }),
        pickup_to_delivery_p50_ms: Type.Number({ minimum: 0 }),
      },
      closed,
    ),
    events: Type.Array(event, { minItems: 1 }),
  },
  {
    ...closed,
    $id: 'tomato-live-replay-v1',
    title: 'Tomato Live recorded simulation',
  },
);
export type Replay = Static<typeof replaySchema>;
type ReplayEvent = Replay['events'][number];

/** Carries only a location in the document, never the offending value. */
export class ReplayError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(`Invalid replay: ${problems.slice(0, 5).join('; ')}`);
    this.problems = problems;
  }
}

const sensitive: [string, RegExp][] = [
  ['a JSON web token', /eyJ[\w-]{8,}\.[\w-]+\.[\w-]+/],
  ['an authorization header', /\bBearer\s+\S{8,}/i],
  ['a database identifier', /\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/i],
  ['a connection string', /\b\w+:\/\/[^\s/"]*:[^\s/"]*@/],
  [
    'a credential field',
    /"[^"]*(token|secret|password|authorization|signature|api_?key)[^"]*"\s*:/i,
  ],
];

const lifecycle = [
  'order_created',
  'payment_confirmed',
  'order_accepted',
  'order_ready',
  'assignment_accepted',
  'order_picked_up',
  'order_delivered',
] as const;

/** Returns the typed document, or throws with every problem it found. */
export function validateReplay(input: unknown): Replay {
  const version = (input as { schema_version?: unknown } | null)
    ?.schema_version;
  if (version !== undefined && version !== replaySchemaVersion)
    throw new ReplayError([`unsupported schema version`]);
  const text = JSON.stringify(input) ?? '';
  const leaks = sensitive.flatMap(([name, pattern]) =>
    pattern.test(text) ? [`contains ${name}`] : [],
  );
  if (leaks.length) throw new ReplayError(leaks);
  if (!Value.Check(replaySchema, input))
    throw new ReplayError(
      [...Value.Errors(replaySchema, input)].map(
        ({ path, message }) => `${path || '/'} ${message}`,
      ),
    );

  const replay: Replay = input;
  const problems: string[] = [];
  const { actors, bounds, clock, events, metrics, orders } = replay;
  const known = new Set<string>();
  for (const { alias } of [
    ...actors.restaurants,
    ...actors.riders,
    ...actors.customers,
    ...orders,
  ]) {
    if (known.has(alias)) problems.push(`duplicate alias ${alias}`);
    known.add(alias);
  }
  const inside = ({ lat, lng }: Point) =>
    lat >= bounds.south_west.lat &&
    lat <= bounds.north_east.lat &&
    lng >= bounds.south_west.lng &&
    lng <= bounds.north_east.lng;
  const locate = (where: string, at: Point) => {
    if (!inside(at)) problems.push(`${where} lies outside the bounds`);
  };
  for (const { alias, point } of actors.restaurants) locate(alias, point);
  for (const { alias, start } of actors.riders) locate(alias, start);
  for (const order of orders) {
    locate(order.alias, order.destination);
    if (!known.has(order.customer) || !known.has(order.restaurant))
      problems.push(`${order.alias} names an unknown actor`);
  }

  const seen = new Map<string, Map<string, { at: number; rider?: string }>>();
  const positions = new Map<string, number[]>();
  let previous = 0;
  events.forEach((entry, index) => {
    const { t_ms, type, order, rider, customer } = entry;
    if (t_ms < previous) problems.push(`event ${index} is out of time order`);
    previous = Math.max(previous, t_ms);
    if (t_ms > clock.duration_ms)
      problems.push(`event ${index} is after the end`);
    for (const name of [order, rider, customer])
      if (name && !known.has(name))
        problems.push(`event ${index} names unknown ${name}`);
    if (entry.point) locate(`event ${index}`, entry.point);
    if (type === 'rider_moved') {
      if (!rider || !entry.point)
        problems.push(`event ${index} is a movement without a position`);
      else positions.set(rider, [...(positions.get(rider) ?? []), t_ms]);
    }
    if (!order) return;
    const history = seen.get(order) ?? new Map();
    seen.set(order, history);
    if (history.has('order_delivered') || history.has('order_cancelled'))
      problems.push(`${order} continues after its terminal event`);
    if (
      (lifecycle as readonly string[]).includes(type) ||
      type === 'order_cancelled'
    ) {
      if (history.has(type)) problems.push(`${order} repeats ${type}`);
      history.set(type, { at: t_ms, ...(rider ? { rider } : {}) });
    }
  });

  // A gap longer than this while carrying work means the recording stopped.
  const longestGap =
    clock.gps_interval_ms * clock.movement_stride * 3 + clock.gps_interval_ms;
  for (const { alias, outcome } of orders) {
    const history = seen.get(alias) ?? new Map();
    const terminal =
      outcome === 'DELIVERED' ? 'order_delivered' : 'order_cancelled';
    const other =
      outcome === 'DELIVERED' ? 'order_cancelled' : 'order_delivered';
    if (!history.has(terminal) || history.has(other)) {
      problems.push(`${alias} has no matching terminal event`);
      continue;
    }
    if (outcome !== 'DELIVERED') continue;
    let last = -1;
    for (const step of lifecycle) {
      const at = history.get(step)?.at;
      if (at === undefined) problems.push(`${alias} lacks ${step}`);
      else if (at < last) problems.push(`${alias} has ${step} too early`);
      last = Math.max(last, at ?? last);
    }
    const accepted = history.get('assignment_accepted');
    const delivered = history.get('order_delivered');
    if (!accepted?.rider || accepted.rider !== delivered?.rider) {
      problems.push(`${alias} was delivered by a different rider`);
      continue;
    }
    const active = (positions.get(accepted.rider) ?? []).filter(
      (at) => at > accepted.at && at < delivered.at,
    );
    const marks = [accepted.at, ...active, delivered.at];
    if (marks.some((at, i) => i && at - marks[i - 1]! > longestGap))
      problems.push(`${alias} has a gap in the movement of its rider`);
  }
  const outcomes = (wanted: string) =>
    orders.filter(({ outcome }) => outcome === wanted).length;
  if (
    metrics.orders !== orders.length ||
    metrics.delivered !== outcomes('DELIVERED') ||
    metrics.cancelled !== outcomes('CANCELLED')
  )
    problems.push('metrics do not match the orders');
  if (events.at(-1)?.type !== 'run_stopping')
    problems.push('the recording has no final event');
  if (problems.length) throw new ReplayError(problems);
  return replay;
}

interface TimelineLine {
  t_ms: number;
  type: string;
  source: 'api' | 'simulator' | 'database';
  order?: string;
  rider?: string;
  customer?: string;
  restaurant?: string;
  role?: string;
  point?: Point;
  detail?: Record<string, unknown>;
}
export interface RunFiles {
  run: {
    run_id: string;
    passed: boolean;
    status: string;
    seed: number;
    started_at: string;
    git: { revision: string };
    features: Replay['scenario']['features'];
    config: {
      profile: string;
      layout: string;
      capacity: number;
      timeScale: number;
      gpsSeconds: number;
    };
    timeline: { movement_stride: number };
    reproduce: string[];
  };
  metrics: {
    fleet: { moved: number };
    dispatch: { waits_ms: Record<string, { p50?: number; p95?: number }> };
    features: {
      batches: { confirmed: number };
      surge: { reordered_offers: number };
    };
  };
  violations: Record<string, number>;
  timeline: TimelineLine[];
}

/**
 * Selects and relabels recorded events. It never adds or interpolates one.
 * Reports from a rider that stands still without work are left out, because
 * the previous position still holds.
 */
export function buildReplay({
  run,
  metrics,
  violations,
  timeline,
}: RunFiles): Replay {
  if (!run.passed || run.status !== 'completed')
    throw new ReplayError(['the source run did not pass']);
  const first = timeline.find(({ type }) => type === 'order_created');
  if (!first) throw new ReplayError(['the source run has no order']);
  // Provisioning precedes demand. Playback starts just before the first order.
  const origin = Math.max(0, first.t_ms - 1000);

  const restaurants: Replay['actors']['restaurants'] = [];
  const riders: Replay['actors']['riders'] = [];
  const customers: Replay['actors']['customers'] = [];
  const orders: Replay['orders'] = [];
  const events: ReplayEvent[] = [];
  const carrying = new Map<string, Set<string>>();
  const where = new Map<string, Point>();
  const finished = new Set<string>();

  for (const line of timeline) {
    const { type, order, rider, customer, detail } = line;
    if (type === 'actor_created') {
      if (line.role === 'restaurant')
        restaurants.push({ alias: line.restaurant!, point: line.point! });
      if (line.role === 'rider')
        riders.push({ alias: rider!, start: line.point! });
      if (line.role === 'customer') customers.push({ alias: customer! });
      continue;
    }
    if (type === 'order_created')
      orders.push({
        alias: order!,
        customer: customer!,
        restaurant: line.restaurant!,
        destination: line.point!,
        outcome: timeline.some(
          (other) => other.order === order && other.type === 'order_cancelled',
        )
          ? 'CANCELLED'
          : 'DELIVERED',
      });
    // The estimate of a finished order can arrive just after its last status.
    if (order && finished.has(order)) continue;
    if (type === 'order_delivered' || type === 'order_cancelled')
      finished.add(order!);
    if (rider) {
      const held = carrying.get(rider) ?? new Set();
      carrying.set(rider, held);
      if (type === 'assignment_accepted') held.add(order!);
      if (type === 'order_delivered') held.delete(order!);
      if (type === 'rider_moved') {
        const before = where.get(rider);
        const point = line.point!;
        where.set(rider, point);
        if (!held.size && before?.lat === point.lat && before.lng === point.lng)
          continue;
      }
    }
    if (line.t_ms < origin) continue;
    events.push({
      t_ms: line.t_ms - origin,
      type: type as ReplayEvent['type'],
      evidence: line.source === 'simulator' ? 'simulated' : 'observed',
      ...(order ? { order } : {}),
      ...(rider ? { rider } : {}),
      ...(customer && type !== 'order_created' ? { customer } : {}),
      // Orders already carry their destination.
      ...(line.point && type === 'rider_moved' ? { point: line.point } : {}),
      ...(detail ? { detail } : {}),
    });
  }

  const points = [
    ...restaurants.map((r) => r.point),
    ...riders.map((r) => r.start),
    ...orders.map((o) => o.destination),
    ...events.flatMap((e) => (e.point ? [e.point] : [])),
  ];
  const range = (key: 'lat' | 'lng') =>
    points.reduce<[number, number]>(
      ([low, high], p) => [Math.min(low, p[key]), Math.max(high, p[key])],
      [Infinity, -Infinity],
    );
  const [south, north] = range('lat');
  const [west, east] = range('lng');
  const wait = (name: string, key: 'p50' | 'p95') =>
    metrics.dispatch.waits_ms[name]?.[key] ?? 0;
  const outcome = (wanted: string) =>
    orders.filter((o) => o.outcome === wanted).length;
  const { config } = run;
  return validateReplay({
    schema: 'tomato-live-replay',
    schema_version: replaySchemaVersion,
    kind: 'recorded_simulation',
    notice:
      'Recorded simulation with synthetic people, places and payments. This is not live production data.',
    scenario: {
      name: config.profile,
      layout: config.layout,
      seed: run.seed,
      features: run.features,
      rider_capacity: config.capacity,
    },
    source: {
      run_id: run.run_id,
      revision: run.git.revision,
      recorded_at: run.started_at,
      reproduce: run.reproduce.at(-1),
    },
    clock: {
      unit: 'ms',
      origin: 'one_second_before_first_order',
      measured_with: 'client_monotonic',
      duration_ms: events.at(-1)?.t_ms ?? 0,
      travel_time_scale: config.timeScale,
      gps_interval_ms: config.gpsSeconds * 1000,
      movement_stride: run.timeline.movement_stride,
    },
    evidence: {
      observed:
        'Confirmed by a response or stream event of the real API in a disposable local environment.',
      simulated: 'An action of the simulator itself.',
      positions:
        'Synthetic coordinates that a simulated rider reported to the API. No position between two reports is recorded.',
    },
    bounds: {
      south_west: { lat: south, lng: west },
      north_east: { lat: north, lng: east },
    },
    actors: { restaurants, riders, customers },
    orders,
    metrics: {
      orders: orders.length,
      delivered: outcome('DELIVERED'),
      cancelled: outcome('CANCELLED'),
      riders_moved: metrics.fleet.moved,
      confirmed_batches: metrics.features.batches.confirmed,
      reordered_offers: metrics.features.surge.reordered_offers,
      correctness_violations: Object.values(violations).reduce(
        (sum, n) => sum + n,
        0,
      ),
      ready_to_offer_p50_ms: wait('READY to first offer', 'p50'),
      ready_to_offer_p95_ms: wait('READY to first offer', 'p95'),
      acceptance_to_pickup_p50_ms: wait('Acceptance to pickup', 'p50'),
      pickup_to_delivery_p50_ms: wait('Pickup to delivery', 'p50'),
    },
    events,
  });
}

/** One event per line keeps a checked-in file small and its diffs readable. */
export function formatReplay(replay: Replay) {
  const { events, ...head } = replay;
  const fields = Object.entries(head).map(
    ([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`,
  );
  const lines = events.map((entry) => JSON.stringify(entry)).join(',\n');
  return `{${fields.join(',\n')},\n"events":[\n${lines}\n]}\n`;
}
