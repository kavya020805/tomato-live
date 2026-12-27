import type { Point } from '../../src/batching/planner.ts';
import type { SimulatorConfig } from './config.ts';

// A public city centre. No address or person is represented.
export const centre: Point = { lat: 23.0225, lng: 72.5714 };
const metersPerDegree = 111_320;

export function generator(seed: number, stream = 0) {
  // Separate streams keep, for example, order destinations unchanged when only
  // the rider count changes.
  let state = ((seed + stream * 104_729) % 2147483646) + 1;
  const next = () => (state = (state * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 8; i++) next();
  return next;
}

export function assertPoint(point: Point): Point {
  if (
    !Number.isFinite(point.lat) ||
    !Number.isFinite(point.lng) ||
    Math.abs(point.lat) > 90 ||
    Math.abs(point.lng) > 180
  )
    throw new RangeError('Invalid coordinates');
  return point;
}

/** Move a point by metres. Longitude degrees shrink with latitude. */
export function offset(origin: Point, east: number, north: number): Point {
  assertPoint(origin);
  if (Math.abs(origin.lat) > 80) throw new RangeError('Too close to a pole');
  const round = (value: number) => Number(value.toFixed(7));
  const lng =
    origin.lng +
    east / (metersPerDegree * Math.cos((origin.lat * Math.PI) / 180));
  return assertPoint({
    lat: round(origin.lat + north / metersPerDegree),
    lng: round(((((lng + 180) % 360) + 360) % 360) - 180),
  });
}

function polar(origin: Point, bearing: number, meters: number) {
  return offset(origin, Math.sin(bearing) * meters, Math.cos(bearing) * meters);
}

/** Seeded places for one waiting rider to cruise to, all within the radius. */
export function patrol(
  seed: number,
  rider: number,
  home: Point,
  radius: number,
) {
  const random = generator(seed, 1000 + rider);
  return () =>
    polar(home, random() * 2 * Math.PI, radius * (0.5 + random() / 2));
}

export type CancelStage = 'customer' | 'restaurant' | 'admin';
export interface OrderSpec {
  alias: string;
  customer: number;
  restaurant: number;
  cohort: string;
  delivery: Point;
  items: { name: string; quantity: number; unit_price: number }[];
  total: number;
  /** Wall-clock milliseconds after the run begins. */
  arrivalMs: number;
  /** Modelled seconds of cooking. The clock divides them by timeScale. */
  preparationSeconds: number;
  cancel?: CancelStage;
  replay: boolean;
}
export interface Scenario {
  centre: Point;
  zones: { name: string; centre: Point; weight: number }[];
  restaurants: { alias: string; zone: string; pickup: Point }[];
  riders: { alias: string; home: Point; capacity: number }[];
  customers: { alias: string }[];
  orders: OrderSpec[];
}

type Zone = Scenario['zones'][number];
function zones({ layout }: SimulatorConfig): Zone[] {
  const at = (name: string, east: number, north: number, weight: number) => ({
    name,
    centre: offset(centre, east, north),
    weight,
  });
  if (layout === 'compact') return [at('centre', 0, 0, 1)];
  if (layout === 'contended')
    return [at('quiet', 0, 0, 1), at('hot', 3300, 0, 2)];
  // Neighbouring zones are 2.1 km apart. The 3 km search radius lets a rider
  // serve more than one of them.
  return [
    at('west', -1500, 0, 1),
    at('north', 0, 1500, 1),
    at('east', 1500, 0, 1),
    at('south', 0, -1500, 1),
  ];
}

const pad = (prefix: string, index: number) =>
  prefix + String(index + 1).padStart(3, '0');

export function createScenario(config: SimulatorConfig): Scenario {
  const { seed, layout } = config;
  const area = zones(config);
  const place = generator(seed, 1),
    fleet = generator(seed, 2),
    demand = generator(seed, 3),
    timing = generator(seed, 4),
    choice = generator(seed, 5);
  const disk = (
    random: () => number,
    origin: Point,
    min: number,
    max: number,
  ) =>
    polar(
      origin,
      random() * 2 * Math.PI,
      Math.sqrt(min ** 2 + random() * (max ** 2 - min ** 2)),
    );

  // A compact layout keeps every ride short, for quick end-to-end checks.
  const reach = layout === 'contended' ? 60 : layout === 'compact' ? 100 : 250;
  const restaurants = Array.from({ length: config.restaurants }, (_, i) => {
    const zone = area[i % area.length]!;
    return {
      alias: pad('S', i),
      zone: zone.name,
      pickup: disk(place, zone.centre, 0, reach),
    };
  });

  const riders = Array.from({ length: config.riders }, (_, i) => {
    let home: Point;
    if (layout === 'contended') {
      // Most of the fleet waits between the zones and can serve either one.
      const east = i % 10 === 0 ? 1100 : 2600;
      home = disk(fleet, offset(centre, east, 0), 0, 80);
    } else {
      // Sparse coverage leaves half the zones without a resident rider.
      const covered = layout === 'sparse' ? area.slice(0, 2) : area;
      home = disk(
        fleet,
        covered[i % covered.length]!.centre,
        0,
        layout === 'compact' ? 250 : 700,
      );
    }
    return { alias: pad('R', i), home, capacity: config.capacity };
  });

  const bearings = restaurants.map(() => demand() * 2 * Math.PI);
  const weights = area.flatMap((zone, i) =>
    Array.from({ length: zone.weight }, () => i),
  );
  const total = config.orders;
  const window = config.arrivalSeconds * 1000;
  // Sustained arrivals are a seeded Poisson process, scaled to the window.
  let elapsed = 0;
  const gaps = Array.from(
    { length: total },
    () => (elapsed += -Math.log(1 - timing())),
  );

  const orders = Array.from({ length: total }, (_, i): OrderSpec => {
    const zone = area[weights[i % weights.length]!]!;
    const local = restaurants.flatMap((store, index) =>
      store.zone === zone.name ? [index] : [],
    );
    // A run with fewer restaurants than zones still places every order.
    const restaurant = local.length
      ? local[Math.floor(demand() * local.length)]!
      : i % restaurants.length;
    const store = restaurants[restaurant]!;
    let cohort = store.zone;
    let delivery: Point;
    if (layout === 'compact') delivery = disk(demand, store.pickup, 150, 400);
    else if (layout === 'contended')
      delivery = disk(demand, offset(centre, 1750, 100), 0, 300);
    else if (layout === 'mixed') {
      // Half the demand shares one corridor per restaurant. The rest leaves in
      // alternating opposite directions.
      // Alternate per round of zones, so every kitchen receives both kinds.
      const round = Math.floor(i / weights.length);
      const shared = round % 2 === 0;
      cohort = shared ? 'corridor' : 'opposed';
      const spread = (demand() - 0.5) * (Math.PI / 12);
      const turn = shared ? 0 : round % 4 === 1 ? Math.PI / 2 : -Math.PI / 2;
      delivery = polar(
        store.pickup,
        bearings[restaurant]! + turn + spread,
        900 + demand() * 500,
      );
    } else delivery = disk(demand, store.pickup, 400, 1600);

    const quantity = 1 + Math.floor(demand() * 3);
    const unit_price = 9900 + Math.floor(demand() * 40) * 500;
    const share = i / Math.max(1, total);
    const arrivalMs =
      config.arrival === 'burst'
        ? 0
        : config.arrival === 'sustained'
          ? (gaps[i]! / elapsed) * window
          : config.arrival === 'hot' && zone.weight > 1
            ? // Concentrated demand lands in one fifth of the window.
              window * (0.4 + share * 0.2)
            : share * window;
    return {
      alias: pad('O', i),
      customer: i % config.customers,
      restaurant,
      cohort,
      delivery,
      items: [{ name: 'Simulated meal', quantity, unit_price }],
      total: quantity * unit_price,
      arrivalMs: Math.round(arrivalMs),
      preparationSeconds: preparation(config, timing),
      replay: false,
    };
  });
  // Choose special orders after the base scenario, so enabling them leaves
  // every location, price and arrival untouched.
  const shuffled = orders
    .map((order) => ({ order, key: choice() }))
    .sort((a, b) => a.key - b.key)
    .map(({ order }) => order);
  const stages = ['customer', 'restaurant', 'admin'] as const;
  shuffled
    .slice(0, config.cancellations)
    .forEach((order, i) => (order.cancel = stages[i % 3]!));
  shuffled.slice(-config.replays || total).forEach((o) => (o.replay = true));

  return {
    centre,
    zones: area,
    restaurants,
    riders,
    customers: Array.from({ length: config.customers }, (_, i) => ({
      alias: pad('C', i),
    })),
    orders,
  };
}

function preparation(config: SimulatorConfig, random: () => number) {
  const draw = random();
  switch (config.preparation) {
    case 'immediate':
      return 0;
    case 'mixed':
      // Quick counters and slower kitchens.
      return Math.round(draw < 0.5 ? 40 + draw * 80 : 120 + (draw - 0.5) * 240);
    default:
      return Math.round(60 + draw * 120);
  }
}

/** READY bursts release finished meals together on a wall-clock boundary. */
export const readyBurstMs = 15_000;
export function readyAt(
  config: Pick<SimulatorConfig, 'preparation' | 'timeScale'>,
  acceptedMs: number,
  seconds: number,
) {
  const finished = acceptedMs + (seconds * 1000) / config.timeScale;
  return config.preparation === 'burst'
    ? Math.ceil(finished / readyBurstMs) * readyBurstMs
    : finished;
}
