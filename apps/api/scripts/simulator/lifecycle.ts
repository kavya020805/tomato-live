import { sql } from 'kysely';
import { distribution, type Distribution } from './metrics.ts';
import type { Db } from './stack.ts';

/** PostgreSQL times for one order, in epoch milliseconds. Null means never. */
export interface OrderTimes {
  id: string;
  created: number;
  paid: number | null;
  ready: number | null;
  offered: number | null;
  assigned: number | null;
  pickedUp: number | null;
  delivered: number | null;
  cancelled: number | null;
  rider: string | null;
  offers: number;
}
/** A slot is occupied from the offer until its resolution. */
export interface Occupancy {
  from: number;
  to: number | null;
}
export interface History {
  orders: OrderTimes[];
  slots: Occupancy[];
}

const ms = (expression: string) =>
  sql.raw(`(extract(epoch FROM ${expression})*1000)::float8`);

export async function history(db: Db): Promise<History> {
  const orders = await sql<OrderTimes>`
    SELECT o.id,${ms('o.created_at')} AS created,
      (SELECT ${ms('p.processed_at')} FROM payment_events p WHERE p.order_id=o.id) AS paid,
      ${ms('e.ready')} AS ready,${ms('d.offered')} AS offered,${ms('d.assigned')} AS assigned,
      ${ms('e.picked')} AS "pickedUp",${ms('e.delivered')} AS delivered,${ms('e.cancelled')} AS cancelled,
      d.rider,coalesce(d.offers,0)::int AS offers
    FROM orders o
    LEFT JOIN LATERAL (SELECT max(occurred_at) FILTER(WHERE status='READY') AS ready,
      max(occurred_at) FILTER(WHERE status='PICKED_UP') AS picked,
      max(occurred_at) FILTER(WHERE status='DELIVERED') AS delivered,
      max(occurred_at) FILTER(WHERE status='CANCELLED') AS cancelled
      FROM order_events WHERE order_id=o.id) e ON true
    LEFT JOIN LATERAL (SELECT min(created_at) AS offered,max(accepted_at) AS assigned,count(*) AS offers,
      (array_agg(rider_id::text) FILTER(WHERE accepted_at IS NOT NULL))[1] AS rider
      FROM dispatch_offers WHERE order_id=o.id) d ON true
    ORDER BY o.created_at,o.id`.execute(db);
  const slots = await sql<Occupancy>`
    SELECT ${ms('created_at')} AS "from",${ms('resolved_at')} AS "to"
    FROM dispatch_offers`.execute(db);
  return { orders: orders.rows, slots: slots.rows };
}

/** Database time at one instant of the run clock, from the middle of a read. */
export async function databaseOffset(db: Db, now: () => number) {
  const before = now();
  const { rows } = await sql<{
    at: number;
  }>`SELECT ${ms('clock_timestamp()')} AS at`.execute(db);
  return rows[0]!.at - (before + now()) / 2;
}

/** Periods in which every slot of the whole fleet was occupied. */
export function fullPeriods(slots: Occupancy[], capacity: number) {
  const changes = slots
    .flatMap(({ from, to }) => [
      { at: from, by: 1 },
      ...(to === null ? [] : [{ at: to, by: -1 }]),
    ])
    // A slot released and reused at the same instant was never full twice.
    .sort((a, b) => a.at - b.at || a.by - b.by);
  const periods: { from: number; to: number }[] = [];
  let occupied = 0;
  let since: number | undefined;
  for (const { at, by } of changes) {
    occupied += by;
    if (occupied >= capacity) since ??= at;
    else if (since !== undefined) {
      if (at > since) periods.push({ from: since, to: at });
      since = undefined;
    }
  }
  if (since !== undefined) periods.push({ from: since, to: Infinity });
  return periods;
}

export function overlap(
  from: number,
  to: number,
  periods: { from: number; to: number }[],
) {
  return periods.reduce(
    (total, period) =>
      total +
      Math.max(0, Math.min(to, period.to) - Math.max(from, period.from)),
    0,
  );
}

type Moment = Exclude<keyof OrderTimes, 'id' | 'rider' | 'offers'>;
const stages: [string, Moment, Moment][] = [
  ['READY to first offer', 'ready', 'offered'],
  ['First offer to acceptance', 'offered', 'assigned'],
  ['READY to accepted assignment', 'ready', 'assigned'],
  ['Acceptance to pickup', 'assigned', 'pickedUp'],
  ['Pickup to delivery', 'pickedUp', 'delivered'],
  ['Creation to delivery', 'created', 'delivered'],
];

export function stageWaits({ orders, slots }: History, fleetSlots: number) {
  const table: Record<string, Distribution> = {};
  for (const [name, from, to] of stages)
    table[name] = distribution(
      orders.flatMap((order) =>
        order[from] === null || order[to] === null
          ? []
          : [order[to] - order[from]],
      ),
    );
  const full = fullPeriods(slots, fleetSlots);
  table['READY to first offer while the whole fleet was full'] = distribution(
    orders.flatMap(({ ready, offered }) =>
      ready === null || offered === null ? [] : [overlap(ready, offered, full)],
    ),
  );
  return table;
}

/** Pickup waits, and how often the same rider collected a newer order first. */
export function pickupWaits(orders: OrderTimes[]) {
  return orders
    .flatMap((order) => {
      const { assigned, pickedUp, rider } = order;
      if (assigned === null || pickedUp === null) return [];
      const overtaken = orders.filter(
        (other) =>
          other.rider === rider &&
          other.assigned !== null &&
          other.assigned > assigned &&
          other.pickedUp !== null &&
          other.pickedUp < pickedUp,
      ).length;
      return [{ id: order.id, wait_ms: pickedUp - assigned, overtaken }];
    })
    .sort((a, b) => b.wait_ms - a.wait_ms);
}

/** Everything that had happened by one instant, read from stored history. */
export function stateAt({ orders, slots }: History, at: number) {
  const by = (key: Moment) =>
    orders.filter((order) => {
      const time = order[key];
      return time !== null && time <= at;
    }).length;
  const created = by('created');
  const delivered = by('delivered');
  const cancelled = by('cancelled');
  const reached = (time: number | null) => time !== null && time <= at;
  return {
    created,
    paid: by('paid'),
    ready: by('ready'),
    offered: by('offered'),
    assigned: by('assigned'),
    picked_up: by('pickedUp'),
    delivered,
    cancelled,
    unfinished: created - delivered - cancelled,
    ready_without_assignment: orders.filter(
      (order) =>
        reached(order.ready) &&
        !reached(order.assigned) &&
        !reached(order.cancelled),
    ).length,
    occupied_slots: slots.filter(
      ({ from, to }) => from <= at && (to === null || to > at),
    ).length,
  };
}
