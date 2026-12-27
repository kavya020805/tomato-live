import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { onlineRider } from '../location/search.ts';
import {
  aggregate,
  type Waiting,
  type Rider,
  type Snapshot,
} from './policy.ts';

const maxRows = 10000;
type Row = { as_of: Date; kind: 'clock' | 'order' | 'rider' } & Waiting & Rider;

// One statement gives both sides the same MVCC snapshot and database clock.
// The sentinel preserves the clock even when there is no work or supply.
// Demonstrations never count as city demand or supply, and see only themselves.
export const evidenceQuery = (session: string | null = null) => sql<Row>`
SELECT statement_timestamp() AS as_of,'clock' AS kind,NULL::uuid AS id,
  NULL::float8 AS lat,NULL::float8 AS lng,NULL::boolean AS due,
  NULL::int AS seconds,NULL::int AS capacity,NULL::int AS occupied
UNION ALL
SELECT statement_timestamp(),'order',o.id,ST_Y(o.pickup_location::geometry),ST_X(o.pickup_location::geometry),
  q.next_attempt_at<=statement_timestamp(),
  greatest(0,floor(extract(epoch FROM statement_timestamp()-q.created_at)))::int,NULL,NULL
FROM dispatch_requests q
JOIN LATERAL (
  SELECT id,pickup_location,customer_id FROM orders
  WHERE id=q.order_id AND status='READY' AND payment_status='SUCCEEDED' AND version=q.ready_sequence
  OFFSET 0
) o ON true
WHERE q.invalidated_at IS NULL AND q.assigned_at IS NULL
  AND (SELECT c.demo_session_id FROM actors c WHERE c.id=o.customer_id) IS NOT DISTINCT FROM ${session}::uuid
  AND NOT EXISTS (SELECT FROM dispatch_offers d WHERE d.order_id=q.order_id
    AND d.slot_limit IS NOT NULL AND d.state='PENDING' AND d.expires_at>statement_timestamp())
UNION ALL
SELECT statement_timestamp(),'rider',l.rider_id,ST_Y(l.position::geometry),ST_X(l.position::geometry),
  NULL,NULL,p.capacity,(SELECT count(*)::int FROM dispatch_offers d WHERE d.rider_id=l.rider_id AND d.slot_limit IS NOT NULL)
FROM rider_locations l JOIN rider_profiles p ON p.actor_id=l.rider_id
WHERE ${onlineRider}
  AND (SELECT a.demo_session_id FROM actors a WHERE a.id=l.rider_id) IS NOT DISTINCT FROM ${session}::uuid
LIMIT ${maxRows + 2}`;

export async function readPressure(
  db: Kysely<DatabaseTables>,
  session: string | null = null,
): Promise<Snapshot> {
  const started = performance.now();
  const { rows } = await evidenceQuery(session).execute(db);
  const as_of = rows.find((row) => row.kind === 'clock')?.as_of;
  if (!as_of || !Number.isFinite(as_of.getTime()) || rows.length > maxRows + 1)
    throw new Error('Incomplete pressure evidence');
  return {
    started,
    as_of,
    ...aggregate(
      rows.filter((row) => row.kind === 'order'),
      rows.filter((row) => row.kind === 'rider'),
    ),
  };
}
