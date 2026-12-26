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
  /** Run-clock milliseconds of the confirmed acceptance. */
  acceptedAt: number;
}

/** Everything the age rule needs. Ages are modelled seconds, like travel. */
export interface Fairness {
  now: number;
  timeScale: number;
  /** Zero turns the rule off and restores plain nearest-stop behaviour. */
  overdueSeconds: number;
}

/** The only legal next stop for one order. Pickup always precedes delivery. */
export function legalStop(task: Task): Stop {
  return {
    ...(task.onboard ? task.delivery : task.pickup),
    order_id: task.id,
    type: task.onboard ? 'DELIVERY' : 'PICKUP',
  };
}

const travelSeconds = (distance: number) =>
  (distance * etaConfig.detourFactor) / etaConfig.defaultSpeedMps;

/**
 * Follow confirmed guidance when it exists. Otherwise take the nearest legal
 * stop, which already includes sensible early drops and shared collections.
 *
 * One exception keeps closer new work from overtaking forever. A rider may
 * collect a newer order only if every order accepted earlier would still be
 * inside the limit once that collection is done. Food already on board can
 * always be delivered, and the oldest order can always be served.
 */
export function chooseStop(
  position: Point,
  tasks: Task[],
  guided: Stop | null,
  fairness?: Fairness,
): Stop {
  if (guided) {
    const task = tasks.find((item) => item.id === guided.order_id);
    if (!task || legalStop(task).type !== guided.type)
      throw new Error('Route guidance names an illegal stop');
    return guided;
  }
  const overtakes = (task: Task, distance: number) => {
    if (!fairness?.overdueSeconds || task.onboard) return false;
    const { now, timeScale, overdueSeconds } = fairness;
    const detour = travelSeconds(distance) + etaConfig.collectionSeconds;
    return tasks.some(
      (older) =>
        older.acceptedAt < task.acceptedAt &&
        ((now - older.acceptedAt) / 1000) * timeScale + detour > overdueSeconds,
    );
  };
  const [stop] = tasks
    .map((task) => {
      const stop = legalStop(task);
      return { task, stop, distance: meters(position, stop) };
    })
    .filter(({ task, distance }) => !overtakes(task, distance))
    .sort((a, b) => a.distance - b.distance || a.task.index - b.task.index);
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
    durationMs: (travelSeconds(distance) / timeScale) * 1000,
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
