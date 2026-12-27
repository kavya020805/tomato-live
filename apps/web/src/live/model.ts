import type { Connection, StreamEvent } from '../api/sse.ts';
import type {
  Eta,
  Offer,
  Order,
  OrderStatus,
  PaymentStatus,
  Point,
  Receipt,
  RiderRoute,
} from '../api/types.ts';

export type LiveLocation = Point & { received_at: string };

/** One order as the server last confirmed it. Nothing here is guessed. */
export type LiveOrder = {
  order: Order;
  /** 1 for the first order of the session. */
  number: number;
  eta: Eta | null;
  location: LiveLocation | null;
  locationFresh: boolean;
  riderId: string | null;
  history: { status: OrderStatus; at: string }[];
  connection: Connection;
  /** How far the server's clock is ahead of this one, in milliseconds. */
  clockAhead: number;
};

const rank: Record<OrderStatus, number> = {
  PLACED: 0,
  ACCEPTED: 1,
  READY: 2,
  PICKED_UP: 3,
  DELIVERED: 4,
  CANCELLED: 5,
};
export const finished = (status: OrderStatus) =>
  status === 'DELIVERED' || status === 'CANCELLED';

/** Responses can overtake each other, but an order never moves backwards. */
const later = (a: OrderStatus, b: OrderStatus) => (rank[b] > rank[a] ? b : a);
const settled = (a: PaymentStatus, b: PaymentStatus) =>
  a === 'SUCCEEDED' ? a : b;

export function mergeOrder(
  current: LiveOrder | undefined,
  next: Order,
  number: number,
): LiveOrder {
  if (!current)
    return {
      order: next,
      number,
      eta: next.eta ?? null,
      location: null,
      locationFresh: false,
      riderId: next.rider_id ?? null,
      history: addHistory(
        [{ status: 'PLACED', at: next.created_at }],
        next.status,
        next.updated_at,
      ),
      connection: 'connecting',
      clockAhead: 0,
    };
  const { order } = current;
  const status = later(order.status, next.status);
  const newer = rank[next.status] >= rank[order.status];
  return {
    ...current,
    order: {
      ...(newer ? { ...order, ...next } : order),
      status,
      payment_status: settled(order.payment_status, next.payment_status),
    },
    eta: newer && next.eta ? next.eta : current.eta,
    history: newer
      ? addHistory(current.history, next.status, next.updated_at)
      : current.history,
    ...(finished(status)
      ? { location: null, locationFresh: false }
      : { riderId: next.rider_id ?? current.riderId }),
  };
}

function addHistory(
  history: LiveOrder['history'],
  status: OrderStatus,
  at: string,
) {
  if (history.some((entry) => entry.status === status)) return history;
  return [...history, { status, at }].sort(
    (a, b) => rank[a.status] - rank[b.status],
  );
}

/** Applies one tracking event. Repeated and outdated events change nothing. */
export function applyEvent(
  current: LiveOrder,
  { event, data }: StreamEvent,
  now = Date.now(),
): LiveOrder {
  if (data['order_id'] !== current.order.id) return current;
  const over = finished(current.order.status);
  const withStatus = (status: OrderStatus) => ({
    ...current,
    order: { ...current.order, status: later(current.order.status, status) },
  });
  switch (event) {
    case 'snapshot': {
      const snapshot = data as {
        status: OrderStatus;
        payment_status: PaymentStatus;
        rider_id: string | null;
        location: LiveLocation | null;
        location_fresh: boolean;
        eta: Eta;
        server_time: string;
      };
      if (rank[snapshot.status] < rank[current.order.status]) return current;
      const done = finished(snapshot.status);
      const next = withStatus(snapshot.status);
      return {
        ...next,
        order: {
          ...next.order,
          payment_status: settled(
            current.order.payment_status,
            snapshot.payment_status,
          ),
        },
        riderId: snapshot.rider_id ?? (done ? current.riderId : null),
        location: done ? null : snapshot.location,
        locationFresh: !done && snapshot.location_fresh,
        eta: snapshot.eta,
        clockAhead: Date.parse(snapshot.server_time) - now || 0,
      };
    }
    case 'status':
    case 'completed':
    case 'cancelled': {
      const { status, occurred_at, eta } = data as {
        status: OrderStatus;
        occurred_at: string;
        eta?: Eta;
      };
      return {
        ...withStatus(status),
        history: addHistory(current.history, status, occurred_at),
        ...(eta ? { eta } : {}),
        // A finished order no longer says where its rider is.
        ...(finished(status) ? { location: null, locationFresh: false } : {}),
      };
    }
    case 'payment':
      return {
        ...current,
        order: {
          ...current.order,
          payment_status: settled(
            current.order.payment_status,
            data['payment_status'] as PaymentStatus,
          ),
        },
      };
    case 'assignment':
      return over
        ? current
        : { ...current, riderId: (data['rider_id'] as string | null) ?? null };
    case 'location':
      return over
        ? current
        : {
            ...current,
            location: data['location'] as LiveLocation | null,
            locationFresh: data['location_fresh'] === true,
          };
    case 'eta':
      return over ? current : { ...current, eta: data['eta'] as Eta };
    default:
      return current;
  }
}

/** The rider as this page drives it. Positions count once confirmed. */
export type RiderState = {
  online: boolean;
  /** The last position the server acknowledged. */
  receipt: Receipt | null;
  /** Where the next synthetic positions lead. */
  heading: 'pickup' | 'delivery' | null;
  offers: Offer[];
  route: RiderRoute | null;
  /** Orders this rider accepted here and has not finished. */
  accepted: string[];
};

export const steps = [
  'order',
  'pay',
  'accept',
  'ready',
  'online',
  'offer',
  'take',
  'approach',
  'collect',
  'ride',
  'deliver',
] as const;
export type Step = (typeof steps)[number];

export const phases = [
  { name: 'Order', from: 'order' },
  { name: 'Payment', from: 'pay' },
  { name: 'Kitchen', from: 'accept' },
  { name: 'Rider', from: 'online' },
  { name: 'Collection', from: 'approach' },
  { name: 'Delivery', from: 'ride' },
] as const satisfies { name: string; from: Step }[];

const arrivedMeters = 25;

export function metersBetween(a: Point, b: Point): number {
  const scale = 111_195;
  const dy = (b.lat - a.lat) * scale;
  const dx =
    (b.lng - a.lng) * scale * Math.cos(((a.lat + b.lat) * Math.PI) / 360);
  return Math.hypot(dx, dy);
}

export const arrived = (receipt: Receipt | null, place: Point) =>
  receipt !== null && metersBetween(receipt, place) <= arrivedMeters;

/** One synthetic step towards a place at a plausible riding speed. */
export function stepTowards(from: Point, to: Point, meters: number): Point {
  const left = metersBetween(from, to);
  if (left <= meters) return { lat: to.lat, lng: to.lng };
  const share = meters / left;
  return {
    lat: from.lat + (to.lat - from.lat) * share,
    lng: from.lng + (to.lng - from.lng) * share,
  };
}

/**
 * What the current order needs next, or null once it is finished. It follows
 * only from confirmed state, so a reload continues at the right step.
 */
export function nextStep(
  live: LiveOrder | undefined,
  rider: RiderState,
  places: { restaurant: Point; customer: Point },
): Step | null {
  if (!live) return 'order';
  const { id, status, payment_status } = live.order;
  switch (status) {
    case 'PLACED':
      return payment_status === 'SUCCEEDED' ? 'accept' : 'pay';
    case 'ACCEPTED':
      return 'ready';
    case 'READY':
      if (rider.accepted.includes(id))
        return arrived(rider.receipt, places.restaurant)
          ? 'collect'
          : 'approach';
      if (!rider.online) return 'online';
      return rider.offers.some((offer) => offer.order_id === id)
        ? 'take'
        : 'offer';
    case 'PICKED_UP':
      return arrived(rider.receipt, places.customer) ? 'deliver' : 'ride';
    case 'DELIVERED':
    case 'CANCELLED':
      return null;
  }
}

export const shortId = (id: string) => id.slice(0, 8);

/** Paise become rupees only on the screen. */
export const rupees = (paise: number) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: paise % 100 ? 2 : 0,
    maximumFractionDigits: 2,
  }).format(paise / 100);
