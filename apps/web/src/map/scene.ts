import type { Focus } from '../replay/selection.ts';
import {
  batchPhase,
  isActive,
  itineraryOf,
  stageOf,
  type NumberedStop,
} from '../replay/selectors.ts';
import type { ReplayState } from '../replay/state.ts';
import type { Timeline } from '../replay/timeline.ts';
import type { RiderPosition } from '../replay/tracks.ts';
import type { Point } from '../replay/types.ts';

export type Layers = {
  restaurants: boolean;
  destinations: boolean;
  idleRiders: boolean;
  sharedRoutes: boolean;
};

/** Fixed places of the recording, looked up once. */
export class Places {
  readonly restaurants: ReadonlyMap<string, Point>;
  readonly pickup: ReadonlyMap<string, Point>;
  readonly destination: ReadonlyMap<string, Point>;
  readonly restaurantOf: ReadonlyMap<string, string>;

  constructor({ document }: Timeline) {
    this.restaurants = new Map(
      document.actors.restaurants.map(({ alias, point }) => [alias, point]),
    );
    this.pickup = new Map(
      document.orders.map((order) => [
        order.alias,
        this.restaurants.get(order.restaurant)!,
      ]),
    );
    this.destination = new Map(
      document.orders.map((order) => [order.alias, order.destination]),
    );
    this.restaurantOf = new Map(
      document.orders.map((order) => [order.alias, order.restaurant]),
    );
  }

  of(stop: { order: string; type: string }): Point {
    const places = stop.type === 'PICKUP' ? this.pickup : this.destination;
    return places.get(stop.order)!;
  }
}

export type StopMarker = {
  kind: 'pickup' | 'delivery' | 'delivered';
  order: string;
  at: Point;
  /** Recommended position, empty if nothing recommends one. */
  number: string;
  label: string;
};

/** The part of the picture that changes only with state and selection. */
export type PlaceScene = {
  restaurants: { at: Point; waiting: number }[];
  destinations: { order: string; at: Point }[];
  stops: StopMarker[];
};

export function placeScene(
  state: ReplayState,
  focus: Focus | null,
  places: Places,
  layers: Layers,
): PlaceScene {
  const collecting = new Set(
    focus?.stops
      .filter(({ type }) => type === 'PICKUP')
      .map(({ order }) => places.restaurantOf.get(order)),
  );
  const waiting = new Map<string, number>();
  const destinations: PlaceScene['destinations'] = [];
  for (const order of state.orders.values()) {
    const stage = stageOf(order);
    if (stage === 'waiting') {
      const alias = places.restaurantOf.get(order.alias)!;
      waiting.set(alias, (waiting.get(alias) ?? 0) + 1);
    }
    if (
      layers.destinations &&
      isActive(stage) &&
      !focus?.orders.includes(order.alias)
    )
      destinations.push({
        order: order.alias,
        at: places.destination.get(order.alias)!,
      });
  }

  // Two collections at one kitchen share a marker, so both numbers show.
  const grouped = new Map<string, NumberedStop[]>();
  for (const stop of focus?.stops ?? []) {
    const { lat, lng } = places.of(stop);
    const key = `${stop.type}:${lat}:${lng}`;
    grouped.set(key, [...(grouped.get(key) ?? []), stop]);
  }
  const stops = [...grouped.values()].map((group): StopMarker => {
    const first = group[0]!;
    const orders = group.map(({ order }) => order).join(' + ');
    const pickup = first.type === 'PICKUP';
    return {
      kind: pickup ? 'pickup' : 'delivery',
      order: first.order,
      at: places.of(first),
      number: group.flatMap(({ number }) => number ?? []).join('·'),
      label: pickup
        ? `${places.restaurantOf.get(first.order)!} · ${orders}`
        : orders,
    };
  });
  for (const order of focus?.delivered ?? [])
    stops.push({
      kind: 'delivered',
      order,
      at: places.destination.get(order)!,
      number: '',
      label: order,
    });

  return {
    restaurants: layers.restaurants
      ? [...places.restaurants]
          .filter(([alias]) => !collecting.has(alias))
          .map(([alias, at]) => ({ at, waiting: waiting.get(alias) ?? 0 }))
      : [],
    destinations,
    stops,
  };
}

export type Leg = { from: Point; to: Point; kind: 'pickup' | 'delivery' };

/**
 * Straight connections, not roads. A numbered itinerary is one chain from the
 * rider. Unnumbered stops only connect each order with what it needs next.
 */
export function legsOf(
  stops: readonly NumberedStop[],
  rider: Point | null,
  places: Places,
): Leg[] {
  const legs: Leg[] = [];
  const kindOf = (stop: NumberedStop) =>
    stop.type === 'PICKUP' ? 'pickup' : 'delivery';
  if (stops.every(({ number }) => number !== null)) {
    let from = rider;
    for (const stop of stops) {
      const to = places.of(stop);
      if (from) legs.push({ from, to, kind: kindOf(stop) });
      from = to;
    }
    return legs;
  }
  for (const stop of stops) {
    const to = places.of(stop);
    const collectFirst =
      stop.type === 'DELIVERY' &&
      stops.some((s) => s.order === stop.order && s.type === 'PICKUP');
    const from = collectFirst ? places.pickup.get(stop.order)! : rider;
    if (from) legs.push({ from, to, kind: kindOf(stop) });
  }
  return legs;
}

export type RiderMarker = {
  alias: string;
  at: RiderPosition;
  working: boolean;
  shared: boolean;
  selected: boolean;
};

/** The part that moves with the riders. */
export type MovingScene = {
  riders: RiderMarker[];
  /** Legs of the selection, or of every shared route if nothing is selected. */
  legs: Leg[];
};

export function movingScene(
  timeline: Timeline,
  state: ReplayState,
  time: number,
  focus: Focus | null,
  places: Places,
  layers: Layers,
  smooth: boolean,
): MovingScene {
  const riders: RiderMarker[] = [];
  const legs = focus && !focus.rider ? legsOf(focus.stops, null, places) : [];
  for (const rider of state.riders.values()) {
    const at = timeline.positionOf(rider.alias, time, smooth);
    const selected = focus?.rider === rider.alias;
    const working = rider.active.length > 0;
    const batch = rider.batchId ? state.batches.get(rider.batchId) : undefined;
    const shared = batch !== undefined && batchPhase(batch, state) === 'active';
    if (selected) legs.push(...legsOf(focus.stops, at, places));
    else if (shared && layers.sharedRoutes && !focus)
      legs.push(...legsOf(itineraryOf(rider.alias, state), at, places));
    if (working || layers.idleRiders || selected)
      riders.push({ alias: rider.alias, at, working, shared, selected });
  }
  return { riders, legs };
}
