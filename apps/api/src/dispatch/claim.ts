import { sql, type Transaction } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { fresh, type Snapshot } from '../surge/policy.ts';

const dueRequest = sql`q.invalidated_at IS NULL AND q.assigned_at IS NULL AND q.next_attempt_at <= statement_timestamp()`;
const readyOrder = sql`o.status='READY' AND o.payment_status='SUCCEEDED' AND o.version=q.ready_sequence`;
const eligible = sql`${dueRequest} AND ${readyOrder}`;
type Job = {
  id: string;
  boost?: number;
  changed?: boolean;
  wait_seconds?: number;
  cleanup_seconds?: number;
};
const baseline = sql<Job>`
  SELECT o.id FROM dispatch_requests q JOIN orders o ON o.id=q.order_id
  WHERE ${eligible}
  ORDER BY q.next_attempt_at,q.created_at,q.order_id
  LIMIT 1 FOR UPDATE OF o SKIP LOCKED`;

// Expiration is a separate opportunity, outside the bounded priority window.
export const cleanupQuery = sql<Job>`
  SELECT o.id,extract(epoch FROM statement_timestamp()-d.expires_at)::float8 AS cleanup_seconds
  FROM dispatch_offers d JOIN dispatch_requests q ON q.order_id=d.order_id JOIN orders o ON o.id=q.order_id
  WHERE d.state='PENDING' AND d.slot_limit IS NOT NULL AND d.expires_at<=statement_timestamp()
    AND ${eligible}
  ORDER BY d.expires_at,o.id
  LIMIT 1 FOR UPDATE OF o SKIP LOCKED`;

export function priorityQuery(priority: Map<string, number>) {
  return sql<Job>`
    WITH due AS MATERIALIZED (
      SELECT q.order_id,q.created_at,q.next_attempt_at,q.ready_sequence
      FROM dispatch_requests q
      WHERE ${dueRequest}
      ORDER BY q.next_attempt_at,q.created_at,q.order_id LIMIT 128
    ), boosts AS (
      SELECT * FROM unnest(${[...priority.keys()]}::uuid[],${[...priority.values()]}::int[]) AS b(id,seconds)
    )
    SELECT o.id,coalesce(b.seconds,0) AS boost,
      extract(epoch FROM statement_timestamp()-q.created_at)::float8 AS wait_seconds,
      o.id<>(SELECT order_id FROM due ORDER BY next_attempt_at,created_at,order_id LIMIT 1) AS changed
    FROM due q JOIN orders o ON o.id=q.order_id LEFT JOIN boosts b ON b.id=o.id
    -- Keep the lock on the outer order and give the planner a bounded key lookup.
    WHERE o.id=ANY(ARRAY(SELECT order_id FROM due)) AND ${readyOrder}
    ORDER BY q.created_at-make_interval(secs=>coalesce(b.seconds,0)),q.created_at,q.order_id
    LIMIT 1 FOR UPDATE OF o SKIP LOCKED`;
}

export class PriorityFailure extends Error {}

export async function claim(
  tx: Transaction<DatabaseTables>,
  snapshot?: Snapshot,
) {
  if (fresh(snapshot)) {
    try {
      const expired = (await cleanupQuery.execute(tx)).rows[0];
      if (expired) return expired;
      const current = fresh(snapshot);
      if (current?.priority.size) {
        const job = (await priorityQuery(current.priority).execute(tx)).rows[0];
        if (job) return job;
      }
    } catch {
      // An aborted SQL transaction needs a fresh baseline transaction.
      throw new PriorityFailure();
    }
  }
  return (await baseline.execute(tx)).rows[0];
}
