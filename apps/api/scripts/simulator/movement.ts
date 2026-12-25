import { meters, type Point } from '../../src/batching/planner.ts';
import { etaConfig } from '../../src/eta/config.ts';

export interface Stop extends Point {
  order_id: string;
  type: 'PICKUP' | 'DELIVERY';
}
export interface Task {
  id: string;
  /** Scenario position, used only to break distance ties. */
  index: number;
  pickup: Point;
  delivery: Point;
  onboard: boolean;
}

/** The only legal next stop for one order. Pickup always precedes delivery. */
export function legalStop(task: Task): Stop {
  return {
    ...(task.onboard ? task.delivery : task.pickup),
    order_id: task.id,
    type: task.onboard ? 'DELIVERY' : 'PICKUP',
  };
}

/**
 * Follow confirmed guidance when it exists. Otherwise take the nearest legal
 * stop, which already includes sensible early drops and shared collections.
 */
export function chooseStop(
  position: Point,
  tasks: Task[],
  guided: Stop | null,
): Stop {
  if (guided) {
    const task = tasks.find((item) => item.id === guided.order_id);
    if (!task || legalStop(task).type !== guided.type)
      throw new Error('Route guidance names an illegal stop');
    return guided;
  }
  const [stop] = tasks
    .map((task) => ({ task, stop: legalStop(task) }))
    .sort(
      (a, b) =>
        meters(position, a.stop) - meters(position, b.stop) ||
        a.task.index - b.task.index,
    );
  if (!stop) throw new Error('No legal stop remains');
  return stop.stop;
}

export interface Leg {
  from: Point;
  to: Point;
  startedAt: number;
  durationMs: number;
  meters: number;
}

/**
 * The straight-line distance, stretched by the shared detour factor and driven
 * at the shared speed. timeScale compresses only this modelled duration.
 */
export function createLeg(
  from: Point,
  to: Point,
  startedAt: number,
  timeScale: number,
): Leg {
  const distance = meters(from, to);
  return {
    from,
    to,
    startedAt,
    meters: distance,
    durationMs:
      ((distance * etaConfig.detourFactor) /
        etaConfig.defaultSpeedMps /
        timeScale) *
      1000,
  };
}

export function progress(leg: Leg, now: number) {
  if (!leg.durationMs) return 1;
  return Math.min(1, Math.max(0, (now - leg.startedAt) / leg.durationMs));
}

/** Linear interpolation. Accurate at city scale, away from the date line. */
export function positionAt(leg: Leg, now: number): Point {
  const share = progress(leg, now);
  if (share === 1) return { lat: leg.to.lat, lng: leg.to.lng };
  const at = (a: number, b: number) => Number((a + (b - a) * share).toFixed(7));
  return {
    lat: at(leg.from.lat, leg.to.lat),
    lng: at(leg.from.lng, leg.to.lng),
  };
}

export function serviceMs(type: Stop['type'], timeScale: number) {
  return (
    ((type === 'PICKUP'
      ? etaConfig.collectionSeconds
      : etaConfig.deliverySeconds) *
      1000) /
    timeScale
  );
}
