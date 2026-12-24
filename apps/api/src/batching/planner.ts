import { etaConfig } from '../eta/config.ts';

export type Point = { lat: number; lng: number };
export interface Assignment {
  id: string;
  pickup: Point;
  delivery: Point;
  onboard: boolean;
  waitSeconds: number;
}

export const defaults = {
  pickupMeters: 1000,
  existingSeconds: 180,
  newSeconds: 240,
  detourPercent: 30,
  savingMeters: 100,
};
export type Policy = typeof defaults;
export type Stop = 'PA' | 'PB' | 'DA' | 'DB';
const sequences: Stop[][] = [
  ['PA', 'DA', 'PB', 'DB'],
  ['PA', 'PB', 'DA', 'DB'],
  ['PA', 'PB', 'DB', 'DA'],
  ['PB', 'DB', 'PA', 'DA'],
  ['PB', 'PA', 'DB', 'DA'],
  ['PB', 'PA', 'DA', 'DB'],
];

// Mean Earth radius. Clamp the haversine at antipodal points.
export function meters(a: Point, b: Point) {
  const radians = Math.PI / 180;
  const h =
    Math.sin(((a.lat - b.lat) * radians) / 2) ** 2 +
    Math.cos(a.lat * radians) *
      Math.cos(b.lat * radians) *
      Math.sin(((a.lng - b.lng) * radians) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(Math.min(1, h)));
}

export function remaining(a: Assignment, b: Assignment) {
  const unique = new Map<string, Stop[]>();
  for (const sequence of sequences) {
    const stops = sequence.filter(
      (stop) => !(stop === 'PA' && a.onboard) && !(stop === 'PB' && b.onboard),
    );
    unique.set(stops.join(''), stops);
  }
  return [...unique.values()];
}

export function cost(
  start: Point,
  a: Assignment,
  b: Assignment,
  stops: Stop[],
  model = etaConfig,
) {
  const points = { PA: a.pickup, PB: b.pickup, DA: a.delivery, DB: b.delivery };
  let from = start,
    distance = 0,
    service = 0,
    deliveryA = 0,
    deliveryB = 0;
  const seconds = () =>
    (distance * model.detourFactor) / model.defaultSpeedMps + service;
  for (const stop of stops) {
    distance += meters(from, points[stop]);
    from = points[stop];
    service += stop.startsWith('P')
      ? model.collectionSeconds
      : model.deliverySeconds;
    if (stop === 'DA') deliveryA = seconds();
    if (stop === 'DB') deliveryB = seconds();
  }
  return {
    stops,
    distance,
    service,
    duration: seconds(),
    deliveryA,
    deliveryB,
  };
}

function shared(stops: Stop[]) {
  return stops.slice(0, -2).every((stop) => stop.startsWith('P'));
}

function limit(
  order: Assignment,
  direct: number,
  seconds: number,
  policy: Policy,
) {
  const protectedOrder =
    order.onboard || order.waitSeconds >= etaConfig.preparationSeconds;
  const absolute = protectedOrder
    ? Math.min(seconds, policy.existingSeconds / 2)
    : seconds;
  // A five-minute denominator floor allows one collection on a short trip.
  const relative = (Math.max(300, direct) * policy.detourPercent) / 100;
  return Math.min(absolute, relative);
}

export function plan(
  start: Point,
  a: Assignment,
  b: Assignment,
  policy: Policy = defaults,
  model = etaConfig,
) {
  if (b.onboard) throw new RangeError('The candidate must be awaiting pickup');
  const routes = remaining(a, b).map((stops) =>
    cost(start, a, b, stops, model),
  );
  const directA = cost(start, a, b, a.onboard ? ['DA'] : ['PA', 'DA'], model);
  const directB = cost(start, a, b, ['PB', 'DB'], model);
  const baseline = Math.min(
    ...routes.filter((r) => !shared(r.stops)).map((r) => r.distance),
  );
  const separation = meters(a.onboard ? start : a.pickup, b.pickup);
  const maxA = limit(a, directA.duration, policy.existingSeconds, policy);
  const maxB = limit(b, directB.duration, policy.newSeconds, policy);
  const evaluated = routes.map((route) => {
    const delayA = route.deliveryA - directA.duration;
    const delayB = route.deliveryB - directB.duration;
    const saving = baseline - route.distance;
    const additionalMeters = route.distance - directA.distance;
    const reason = !shared(route.stops)
      ? 'SEQUENTIAL'
      : separation > policy.pickupMeters
        ? 'PICKUP_TOO_FAR'
        : delayA > maxA
          ? 'EXISTING_ORDER_DELAY'
          : delayB > maxB
            ? 'NEW_ORDER_DELAY'
            : saving < policy.savingMeters
              ? 'INSUFFICIENT_SAVINGS'
              : 'COMPATIBLE';
    return { ...route, delayA, delayB, additionalMeters, saving, reason };
  });
  const selected = evaluated
    .filter((r) => r.reason === 'COMPATIBLE')
    .sort(
      (x, y) =>
        Math.max(x.delayA, x.delayB) - Math.max(y.delayA, y.delayB) ||
        x.delayA + x.delayB - y.delayA - y.delayB ||
        x.distance - y.distance ||
        evaluated.indexOf(x) - evaluated.indexOf(y),
    )[0];
  return {
    baseline,
    directA: directA.duration,
    directB: directB.duration,
    separation,
    maxA,
    maxB,
    evaluated,
    selected,
  };
}
