import type { ReplayDocument, ReplayEvent } from './types.ts';

export type ReplayErrorCode =
  'unreadable' | 'wrong_schema' | 'wrong_version' | 'invalid' | 'empty';

export class ReplayError extends Error {
  readonly code: ReplayErrorCode;

  constructor(code: ReplayErrorCode, message: string) {
    super(message);
    this.name = 'ReplayError';
    this.code = code;
  }
}

export type ParsedReplay = {
  document: ReplayDocument;
  /** Events of a type this client does not know. They are left out. */
  ignoredEvents: number;
};

type Fields = Record<string, unknown>;

const fail = (path: string, expected: string): never => {
  throw new ReplayError('invalid', `${path} should be ${expected}.`);
};

function object(value: unknown, path: string): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return fail(path, 'an object');
  return value as Fields;
}

function list(value: unknown, path: string): unknown[] {
  return Array.isArray(value) ? value : fail(path, 'a list');
}

function text(value: unknown, path: string): string {
  return typeof value === 'string' && value !== ''
    ? value
    : fail(path, 'a non-empty string');
}

function number(value: unknown, path: string, minimum = 0): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum
    ? value
    : fail(path, `a number of at least ${minimum}`);
}

function flag(value: unknown, path: string): void {
  if (typeof value !== 'boolean') fail(path, 'true or false');
}

function point(value: unknown, path: string): void {
  const { lat, lng } = object(value, path);
  const valid =
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180;
  if (!valid) fail(path, 'a coordinate with lat and lng');
}

type Aliases = {
  orders: ReadonlySet<string>;
  riders: ReadonlySet<string>;
};

const reference = (
  value: unknown,
  known: ReadonlySet<string>,
  path: string,
) => {
  if (typeof value !== 'string' || !known.has(value))
    fail(path, 'a known alias');
};

const pressureLevels = new Set(['NORMAL', 'HIGH', 'CRITICAL']);

const needsOrder = (e: Fields, path: string, known: Aliases) =>
  reference(e['order'], known.orders, `${path}.order`);
const needsRider = (e: Fields, path: string, known: Aliases) =>
  reference(e['rider'], known.riders, `${path}.rider`);
const needsBoth = (e: Fields, path: string, known: Aliases) => {
  needsOrder(e, path, known);
  needsRider(e, path, known);
};

const checks: Record<
  ReplayEvent['type'],
  (event: Fields, path: string, known: Aliases) => void
> = {
  order_created: needsOrder,
  payment_confirmed: needsOrder,
  order_accepted: needsOrder,
  order_ready: needsOrder,
  order_cancelled: needsOrder,
  offer_observed: needsBoth,
  assignment_accepted: needsBoth,
  order_picked_up: needsBoth,
  order_delivered: needsBoth,
  route_confirmed(event, path, known) {
    needsRider(event, path, known);
    const detail = object(event['detail'], `${path}.detail`);
    number(detail['version'], `${path}.detail.version`);
    const stops = list(detail['stops'], `${path}.detail.stops`);
    if (stops.length === 0) fail(`${path}.detail.stops`, 'a list with stops');
    for (const [index, value] of stops.entries()) {
      const at = `${path}.detail.stops[${index}]`;
      const stop = object(value, at);
      reference(stop['order'], known.orders, `${at}.order`);
      if (stop['type'] !== 'PICKUP' && stop['type'] !== 'DELIVERY')
        fail(`${at}.type`, 'PICKUP or DELIVERY');
    }
  },
  rider_moved(event, path, known) {
    needsRider(event, path, known);
    point(event['point'], `${path}.point`);
  },
  eta_observed(event, path, known) {
    needsOrder(event, path, known);
    const detail = object(event['detail'], `${path}.detail`);
    text(detail['stage'], `${path}.detail.stage`);
    text(detail['method'], `${path}.detail.method`);
    for (const key of ['remaining_seconds', 'lower_seconds', 'upper_seconds'])
      number(detail[key], `${path}.detail.${key}`);
    flag(detail['shared'], `${path}.detail.shared`);
  },
  surge_snapshot(event, path) {
    const detail = object(event['detail'], `${path}.detail`);
    for (const key of [
      'waiting',
      'free_slots',
      'online_riders',
      'delayed_in_page',
    ])
      number(detail[key], `${path}.detail.${key}`);
    const levels = object(detail['levels'], `${path}.detail.levels`);
    for (const [level, zones] of Object.entries(levels)) {
      if (!pressureLevels.has(level))
        fail(`${path}.detail.levels`, 'keyed by a known pressure level');
      number(zones, `${path}.detail.levels.${level}`);
    }
  },
  rate_limited() {},
  fault_injected() {},
  run_stopping() {},
};

const isKnownType = (type: unknown): type is ReplayEvent['type'] =>
  typeof type === 'string' && Object.hasOwn(checks, type);

const metricNames = [
  'orders',
  'delivered',
  'cancelled',
  'riders_moved',
  'confirmed_batches',
  'reordered_offers',
  'correctness_violations',
  'ready_to_offer_p50_ms',
  'ready_to_offer_p95_ms',
  'acceptance_to_pickup_p50_ms',
  'pickup_to_delivery_p50_ms',
];

function aliasSet(values: unknown[], path: string): Set<string> {
  const aliases = new Set<string>();
  for (const [index, value] of values.entries()) {
    const alias = text(
      object(value, `${path}[${index}]`)['alias'],
      `${path}[${index}].alias`,
    );
    if (aliases.has(alias)) fail(`${path}[${index}].alias`, 'unique');
    aliases.add(alias);
  }
  return aliases;
}

/**
 * Checks everything the client reads and returns the same data, typed. A
 * problem stops the replay with a message, so no view is ever built on a guess.
 * Events must already be in time order, as the exporter guarantees.
 */
export function parseReplay(input: unknown): ParsedReplay {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    throw new ReplayError('unreadable', 'The file is not a recording.');
  const root = input as Fields;
  if (
    root['schema'] !== 'tomato-live-replay' ||
    root['kind'] !== 'recorded_simulation'
  )
    throw new ReplayError(
      'wrong_schema',
      'The file is not a Tomato Live recorded simulation.',
    );
  if (root['schema_version'] !== 1)
    throw new ReplayError(
      'wrong_version',
      `This client reads schema version 1. The file has version ${String(root['schema_version'])}.`,
    );

  text(root['notice'], 'notice');
  const scenario = object(root['scenario'], 'scenario');
  text(scenario['name'], 'scenario.name');
  text(scenario['layout'], 'scenario.layout');
  number(scenario['seed'], 'scenario.seed');
  number(scenario['rider_capacity'], 'scenario.rider_capacity', 1);
  const features = object(scenario['features'], 'scenario.features');
  for (const key of ['batching', 'surge', 'rateLimits'])
    flag(features[key], `scenario.features.${key}`);
  const source = object(root['source'], 'source');
  for (const key of ['run_id', 'revision', 'recorded_at', 'reproduce'])
    text(source[key], `source.${key}`);
  const clock = object(root['clock'], 'clock');
  const duration = number(clock['duration_ms'], 'clock.duration_ms');
  number(clock['travel_time_scale'], 'clock.travel_time_scale', 1);
  number(clock['gps_interval_ms'], 'clock.gps_interval_ms', 1);
  const bounds = object(root['bounds'], 'bounds');
  point(bounds['south_west'], 'bounds.south_west');
  point(bounds['north_east'], 'bounds.north_east');
  const metrics = object(root['metrics'], 'metrics');
  for (const key of metricNames) number(metrics[key], `metrics.${key}`);

  const actors = object(root['actors'], 'actors');
  const restaurants = list(actors['restaurants'], 'actors.restaurants');
  const riders = list(actors['riders'], 'actors.riders');
  const kitchens = aliasSet(restaurants, 'actors.restaurants');
  const riderAliases = aliasSet(riders, 'actors.riders');
  aliasSet(list(actors['customers'], 'actors.customers'), 'actors.customers');
  for (const [index, value] of restaurants.entries())
    point((value as Fields)['point'], `actors.restaurants[${index}].point`);
  for (const [index, value] of riders.entries())
    point((value as Fields)['start'], `actors.riders[${index}].start`);

  const orders = list(root['orders'], 'orders');
  const orderAliases = aliasSet(orders, 'orders');
  for (const [index, value] of orders.entries()) {
    const order = value as Fields;
    const path = `orders[${index}]`;
    text(order['customer'], `${path}.customer`);
    reference(order['restaurant'], kitchens, `${path}.restaurant`);
    point(order['destination'], `${path}.destination`);
    if (order['outcome'] !== 'DELIVERED' && order['outcome'] !== 'CANCELLED')
      fail(`${path}.outcome`, 'DELIVERED or CANCELLED');
  }

  const raw = list(root['events'], 'events');
  if (raw.length === 0 || orders.length === 0)
    throw new ReplayError('empty', 'The recording contains no activity.');
  const known: Aliases = { orders: orderAliases, riders: riderAliases };
  const events: ReplayEvent[] = [];
  let previous = 0;
  for (const [index, value] of raw.entries()) {
    const path = `events[${index}]`;
    const event = object(value, path);
    const time = number(event['t_ms'], `${path}.t_ms`);
    if (time < previous) fail(`${path}.t_ms`, 'in time order');
    if (time > duration) fail(`${path}.t_ms`, 'inside the recording');
    previous = time;
    if (event['evidence'] !== 'observed' && event['evidence'] !== 'simulated')
      fail(`${path}.evidence`, 'observed or simulated');
    const type = event['type'];
    if (!isKnownType(type)) continue;
    checks[type](event, path, known);
    events.push(event as unknown as ReplayEvent);
  }
  if (events.length === 0)
    throw new ReplayError('empty', 'The recording contains no known events.');

  return {
    document: { ...(root as unknown as ReplayDocument), events },
    ignoredEvents: raw.length - events.length,
  };
}
