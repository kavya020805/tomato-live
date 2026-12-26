import {
  batchOfOrder,
  batchStops,
  itineraryOf,
  stageOf,
  stopDoneAt,
  type NumberedStop,
} from './selectors.ts';
import type { ReplayState } from './state.ts';

export type Selection =
  | { kind: 'order'; id: string }
  | { kind: 'rider'; id: string }
  | { kind: 'batch'; id: string };

export type Focus = {
  /** The rider doing the work at this moment, if there is one. */
  rider: string | null;
  orders: string[];
  /** Outstanding stops only. Finished ones stay in the inspector. */
  stops: NumberedStop[];
  /** Selected orders that are already delivered. */
  delivered: string[];
};

/** An order on its own can only be collected first and delivered second. */
export const soloStops = (order: string): NumberedStop[] => [
  { order, type: 'PICKUP', number: 1 },
  { order, type: 'DELIVERY', number: 2 },
];

/** What a selection means at this moment. Null if it does not exist yet. */
export function focusOf(
  selection: Selection | null,
  state: ReplayState,
): Focus | null {
  if (!selection) return null;
  const isDelivered = (alias: string) =>
    state.orders.get(alias)?.deliveredAt !== null;

  if (selection.kind === 'rider') {
    const rider = state.riders.get(selection.id);
    if (!rider) return null;
    return {
      rider: rider.alias,
      orders: rider.active,
      stops: itineraryOf(rider.alias, state),
      delivered: [],
    };
  }
  if (selection.kind === 'batch') {
    const batch = state.batches.get(selection.id);
    if (!batch) return null;
    const stops = batchStops(batch).filter(
      (stop) => stopDoneAt(stop, state) === null,
    );
    return {
      rider: stops.length ? batch.rider : null,
      orders: batch.orders,
      stops,
      delivered: batch.orders.filter(isDelivered),
    };
  }

  const order = state.orders.get(selection.id);
  const stage = order ? stageOf(order) : null;
  if (!order || !stage) return null;
  if (stage === 'delivered' || stage === 'cancelled')
    return {
      rider: null,
      orders: [order.alias],
      stops: [],
      delivered: stage === 'delivered' ? [order.alias] : [],
    };
  if (order.rider) {
    // The shared route matters for both orders, so all its stops are shown.
    const shared =
      state.riders.get(order.rider)?.batchId ===
      (batchOfOrder(order.alias, state)?.id ?? '');
    const stops = shared
      ? itineraryOf(order.rider, state)
      : soloStops(order.alias).filter(
          (stop) => stopDoneAt(stop, state) === null,
        );
    return {
      rider: order.rider,
      orders: [...new Set(stops.map((stop) => stop.order))],
      stops,
      delivered: [],
    };
  }
  return {
    rider: null,
    orders: [order.alias],
    stops: soloStops(order.alias),
    delivered: [],
  };
}
