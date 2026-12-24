import { sql, type Transaction } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { locationFreshSeconds } from '../location/service.ts';
import {
  cost,
  plan,
  remaining,
  type Assignment,
  type Point,
  type Policy,
} from './planner.ts';

type Tx = Transaction<DatabaseTables>;
export type Observe = (event: Record<string, unknown>) => void;

export function point(column: string) {
  const geometry = sql.ref(column);
  return sql`json_build_object('lat', ST_Y(${geometry}::geometry), 'lng', ST_X(${geometry}::geometry))`;
}

// The profile lock serializes accepted work. Never lock a partner order here.
// One extra row is enough to disqualify a pair, regardless of profile capacity.
export function workload(rider: string, candidate: string) {
  return sql<Assignment & { start: Point | null }>`
    SELECT o.id, o.status = 'PICKED_UP' AS onboard,
      extract(epoch FROM statement_timestamp() - q.created_at)::float8 AS "waitSeconds",
      ${point('o.pickup_location')} AS pickup, ${point('o.delivery_location')} AS delivery,
      CASE WHEN l.received_at > statement_timestamp() - make_interval(secs => ${locationFreshSeconds})
        THEN ${point('l.position')} END AS start
    FROM dispatch_offers d
    JOIN orders o ON o.id = d.order_id
    JOIN dispatch_requests q ON q.order_id = o.id
    LEFT JOIN rider_locations l ON l.rider_id = d.rider_id
    WHERE d.rider_id = ${rider} AND d.slot_limit IS NOT NULL
      AND (d.state = 'ACCEPTED' OR (d.order_id = ${candidate} AND d.state = 'PENDING'))
    LIMIT 3
  `;
}

async function close(
  tx: Tx,
  rider: string,
  state: 'DELIVERED' | 'CANCELLED' | 'SUPERSEDED',
) {
  const result =
    await sql`UPDATE rider_routes SET state = ${state}, version = version + 1,
    stops = ARRAY[]::text[], meters = 0, seconds = 0, updated_at = clock_timestamp()
    WHERE rider_id = ${rider} AND state = 'ACTIVE' RETURNING id`.execute(tx);
  if (result.rows.length) return { event: 'dissolved', state };
}

export async function assess(
  tx: Tx,
  rider: string,
  candidate: string,
  policy: Policy | null,
  preview: boolean,
) {
  const { rows } = await workload(rider, candidate).execute(tx);
  if (rows.length > 2) {
    if (!preview) return close(tx, rider, 'SUPERSEDED');
    return { event: 'opportunity', reason: 'ADDITIONAL_ASSIGNMENTS' };
  }
  if (rows.length !== 2 || !policy) return;
  const a = rows.find((row) => row.id !== candidate);
  const b = rows.find((row) => row.id === candidate);
  if (!a || !b) throw new Error('Missing assignment');
  const event = preview ? 'opportunity' : 'rejected';
  if (!a.start) return { event, reason: 'NO_FRESH_LOCATION' };
  const {
    selected,
    evaluated,
    baseline,
    directA,
    directB,
    maxA,
    maxB,
    separation,
  } = plan(a.start, a, b, policy);
  if (!selected)
    return {
      event,
      reason: 'NO_FEASIBLE_SEQUENCE',
      rejections: [...new Set(evaluated.map((r) => r.reason))],
    };
  const { stops, distance, duration, saving, delayA, delayB } = selected;
  if (!preview) {
    const decision = {
      policy,
      baseline,
      directA,
      directB,
      maxA,
      maxB,
      separation,
      selected,
    };
    await tx
      .insertInto('rider_routes')
      .values({
        rider_id: rider,
        order_a: a.id,
        order_b: b.id,
        stops,
        meters: distance,
        seconds: duration,
        decision,
      })
      .execute();
  }
  return {
    event: preview ? 'opportunity' : 'confirmed',
    reason: 'COMPATIBLE',
    savingMeters: Math.round(saving),
    delaySeconds: [Math.round(delayA), Math.round(delayB)],
  };
}

export async function advance(
  tx: Tx,
  rider: string,
  order: string,
  status: 'PICKED_UP' | 'DELIVERED' | 'CANCELLED',
) {
  if (status !== 'PICKED_UP') return close(tx, rider, status);
  const route = await tx
    .selectFrom('rider_routes')
    .select(['id', 'order_a', 'order_b'])
    .where('rider_id', '=', rider)
    .where('state', '=', 'ACTIVE')
    .executeTakeFirst();
  if (!route) return;
  const { rows } = await workload(rider, order).execute(tx);
  const a = rows.find((row) => row.id === route.order_a);
  const b = rows.find((row) => row.id === route.order_b);
  if (!a || !b || rows.length !== 2)
    throw new Error('Inconsistent route membership');
  // The pickup is the last known stop when GPS is unavailable. Preserve custody
  // and finish both collections before either drop, even after a different pickup.
  const start = a.start ?? (order === a.id ? a.pickup : b.pickup);
  const options = remaining(a, b).filter(
    (stops) => stops.length === 2 || stops[0]!.startsWith('P'),
  );
  const next = options
    .map((stops) => cost(start, a, b, stops))
    .sort((x, y) => x.distance - y.distance)[0]!;
  await tx
    .updateTable('rider_routes')
    .set({
      stops: next.stops,
      meters: next.distance,
      seconds: next.duration,
      version: sql<number>`version + 1`,
      updated_at: sql<Date>`clock_timestamp()`,
    })
    .where('id', '=', route.id)
    .executeTakeFirstOrThrow();
  return { event: 'recalculated', remainingMeters: Math.round(next.distance) };
}
