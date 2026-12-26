import type {
  EtaDetail,
  ReplayDocument,
  ReplayEvent,
  RouteStop,
  SurgeDetail,
} from './types.ts';

export type OrderState = {
  alias: string;
  placedAt: number | null;
  paidAt: number | null;
  acceptedAt: number | null;
  readyAt: number | null;
  /** An offer is not an assignment. It only records who was asked. */
  offer: { rider: string; at: number } | null;
  rider: string | null;
  assignedAt: number | null;
  pickedUpAt: number | null;
  deliveredAt: number | null;
  cancelledAt: number | null;
  eta: (EtaDetail & { at: number }) | null;
};

/** A confirmed route for two orders, as `route_confirmed` recorded it. */
export type Batch = {
  id: string;
  rider: string;
  confirmedAt: number;
  version: number;
  orders: string[];
  stops: RouteStop[];
};

export type RiderState = {
  alias: string;
  active: string[];
  delivered: string[];
  batchId: string | null;
};

export type ReplayState = {
  orders: ReadonlyMap<string, OrderState>;
  riders: ReadonlyMap<string, RiderState>;
  batches: ReadonlyMap<string, Batch>;
  surge: (SurgeDetail & { at: number }) | null;
};

/** Everything that changes state. Movement only changes positions. */
export type StateEvent = Exclude<ReplayEvent, { type: 'rider_moved' }>;

type Draft = {
  orders: Map<string, OrderState>;
  riders: Map<string, RiderState>;
  batches: Map<string, Batch>;
  surge: ReplayState['surge'];
};

export function initialState(document: ReplayDocument): ReplayState {
  return {
    orders: new Map(
      document.orders.map(({ alias }) => [
        alias,
        {
          alias,
          placedAt: null,
          paidAt: null,
          acceptedAt: null,
          readyAt: null,
          offer: null,
          rider: null,
          assignedAt: null,
          pickedUpAt: null,
          deliveredAt: null,
          cancelledAt: null,
          eta: null,
        },
      ]),
    ),
    riders: new Map(
      document.actors.riders.map(({ alias }) => [
        alias,
        { alias, active: [], delivered: [], batchId: null },
      ]),
    ),
    batches: new Map(),
    surge: null,
  };
}

function changeOrder(draft: Draft, alias: string, change: Partial<OrderState>) {
  const order = draft.orders.get(alias);
  if (order) draft.orders.set(alias, { ...order, ...change });
}

function release(draft: Draft, alias: string, delivered: boolean) {
  const riderAlias = draft.orders.get(alias)?.rider;
  const rider = riderAlias ? draft.riders.get(riderAlias) : undefined;
  if (!rider) return;
  draft.riders.set(rider.alias, {
    ...rider,
    active: rider.active.filter((order) => order !== alias),
    delivered: delivered ? [...rider.delivered, alias] : rider.delivered,
    // The backend retires a shared route at its first finished order.
    batchId: null,
  });
}

function apply(draft: Draft, event: StateEvent): void {
  const at = event.t_ms;
  switch (event.type) {
    case 'order_created':
      return changeOrder(draft, event.order, { placedAt: at });
    case 'payment_confirmed':
      return changeOrder(draft, event.order, { paidAt: at });
    case 'order_accepted':
      return changeOrder(draft, event.order, { acceptedAt: at });
    case 'order_ready':
      return changeOrder(draft, event.order, { readyAt: at });
    case 'offer_observed':
      return changeOrder(draft, event.order, {
        offer: { rider: event.rider, at },
      });
    case 'assignment_accepted': {
      changeOrder(draft, event.order, { rider: event.rider, assignedAt: at });
      const rider = draft.riders.get(event.rider);
      if (rider)
        draft.riders.set(rider.alias, {
          ...rider,
          active: [...rider.active, event.order],
        });
      return;
    }
    case 'order_picked_up':
      return changeOrder(draft, event.order, { pickedUpAt: at });
    case 'order_delivered':
      release(draft, event.order, true);
      return changeOrder(draft, event.order, { deliveredAt: at });
    case 'order_cancelled':
      release(draft, event.order, false);
      return changeOrder(draft, event.order, { cancelledAt: at });
    case 'route_confirmed': {
      const orders = [...new Set(event.detail.stops.map((s) => s.order))];
      // A revised route for the same orders replaces the earlier one.
      const id = `${event.rider}:${[...orders].sort().join('+')}`;
      const earlier = draft.batches.get(id);
      draft.batches.set(id, {
        id,
        rider: event.rider,
        confirmedAt: earlier?.confirmedAt ?? at,
        version: event.detail.version,
        orders,
        stops: event.detail.stops,
      });
      const rider = draft.riders.get(event.rider);
      if (rider) draft.riders.set(rider.alias, { ...rider, batchId: id });
      return;
    }
    case 'eta_observed':
      return changeOrder(draft, event.order, { eta: { ...event.detail, at } });
    case 'surge_snapshot':
      draft.surge = { ...event.detail, at };
      return;
    case 'rate_limited':
    case 'fault_injected':
    case 'run_stopping':
      return;
  }
}

/** Returns a new state. The given one is never changed. */
export function applyEvents(
  state: ReplayState,
  events: readonly StateEvent[],
  from: number,
  to: number,
): ReplayState {
  if (to <= from) return state;
  const draft: Draft = {
    orders: new Map(state.orders),
    riders: new Map(state.riders),
    batches: new Map(state.batches),
    surge: state.surge,
  };
  for (let index = from; index < to; index += 1) apply(draft, events[index]!);
  return draft;
}
