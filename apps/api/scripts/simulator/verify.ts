import { sql } from 'kysely';
import { reconcile } from '../reconcile.ts';
import type { Db } from './stack.ts';

/** What the simulated actors believe, taken only from confirmed responses. */
export interface Expectation {
  created: number;
  delivered: number;
  cancelled: number;
  capacity: number;
  batching: boolean;
  /** Final status by order ID, for orders an actor finished. */
  outcomes: Map<string, 'DELIVERED' | 'CANCELLED'>;
}

// These checks extend reconcile.ts with routes, amounts, ordering and a second
// view of capacity. They read history, so a transient violation still shows.
async function inspect(db: Db, capacity: number) {
  const { rows } = await sql<{
    violations: Record<string, number>;
    facts: Record<string, number>;
  }>`
 WITH offers AS (
  SELECT d.*,p.capacity FROM dispatch_offers d JOIN rider_profiles p ON p.actor_id=d.rider_id
 ), members AS (
  SELECT r.*,a.rider_id AS rider_a,b.rider_id AS rider_b,a.accepted_at AS from_a,b.accepted_at AS from_b,
   a.resolved_at AS to_a,b.resolved_at AS to_b,a.state AS state_a,b.state AS state_b
  FROM rider_routes r
  LEFT JOIN offers a ON a.order_id=r.order_a AND a.accepted_at IS NOT NULL
  LEFT JOIN offers b ON b.order_id=r.order_b AND b.accepted_at IS NOT NULL
 )
 SELECT json_build_object(
  'historicalOverCapacity',(SELECT count(*) FROM offers x WHERE (SELECT count(*) FROM offers y
    WHERE y.rider_id=x.rider_id AND y.created_at<=x.created_at AND (y.resolved_at IS NULL OR y.resolved_at>x.created_at))>x.capacity),
  'unexpectedCapacity',(SELECT count(*) FROM offers WHERE capacity<>${capacity}),
  'invalidRouteMembers',(SELECT count(*) FROM members WHERE rider_a IS DISTINCT FROM rider_id OR rider_b IS DISTINCT FROM rider_id
    OR greatest(from_a,from_b)>created_at OR least(to_a,to_b)<created_at),
  'overlappingRoutes',(SELECT count(*) FROM members x JOIN members y ON x.rider_id=y.rider_id AND x.id<y.id
    AND x.created_at<CASE WHEN y.state='ACTIVE' THEN 'infinity' ELSE y.updated_at END
    AND y.created_at<CASE WHEN x.state='ACTIVE' THEN 'infinity' ELSE x.updated_at END),
  'staleActiveRoutes',(SELECT count(*) FROM members WHERE state='ACTIVE' AND NOT coalesce(state_a='ACCEPTED' AND state_b='ACCEPTED',false)),
  'invalidAmounts',(SELECT count(*) FROM orders WHERE total<=0)+(SELECT count(*) FROM payment_events WHERE amount<=0)
    +(SELECT count(*) FROM orders o JOIN (SELECT order_id,sum(quantity::bigint*unit_price) AS total FROM order_items GROUP BY order_id) i
      ON i.order_id=o.id WHERE i.total<>o.total),
  'lateSettlement',(SELECT count(*) FROM order_events e LEFT JOIN payment_events p ON p.order_id=e.order_id
    WHERE e.status='ACCEPTED' AND (p.processed_at IS NULL OR p.processed_at>e.occurred_at)),
  'unorderedHistory',(SELECT count(*) FROM (SELECT occurred_at,lag(occurred_at) OVER (PARTITION BY order_id ORDER BY sequence) AS prior
    FROM order_events) h WHERE occurred_at<prior)
 ) AS violations,
 json_build_object(
  'activeRoutes',(SELECT count(*) FROM members WHERE state='ACTIVE'),
  'occupiedSlots',(SELECT count(*) FROM offers WHERE slot_limit IS NOT NULL),
  'pendingRequests',(SELECT count(*) FROM dispatch_requests WHERE assigned_at IS NULL AND invalidated_at IS NULL),
  'confirmedBatches',(SELECT count(*) FROM members),
  'completedSharedDeliveries',(SELECT count(*) FROM members WHERE state_a='COMPLETED' AND state_b='COMPLETED'),
  'plannedSavingMeters',(SELECT coalesce(round(sum((decision#>>'{selected,saving}')::numeric)),0) FROM members)
 ) AS facts`.execute(db);
  return rows[0]!;
}

export type Reconciliation = Awaited<ReturnType<typeof verify>>;
export async function verify(db: Db, expected: Expectation) {
  const core = await reconcile(db);
  const extra = await inspect(db, expected.capacity);
  const { rows } = await sql<{
    id: string;
    status: string;
  }>`SELECT id,status FROM orders`.execute(db);
  const stored = new Map(rows.map((row) => [row.id, row.status]));
  let disagreements = 0;
  for (const [id, status] of expected.outcomes)
    if (stored.get(id) !== status) disagreements++;
  return {
    counts: core.counts,
    facts: extra.facts,
    violations: {
      ...core.violations,
      ...extra.violations,
      simulatorDisagreement: disagreements,
    } as Record<string, number>,
  };
}

/**
 * Turns database evidence into named failures. An interrupted run may leave
 * work behind, but it may not break an invariant.
 */
export function judge(
  result: Reconciliation,
  expected: Omit<Expectation, 'outcomes'>,
  finished: boolean,
): string[] {
  const failures: string[] = [];
  for (const [name, count] of Object.entries(result.violations))
    if (count !== 0) failures.push(`${name}: ${count}`);
  const { counts, facts } = result;
  if (!expected.batching && facts.confirmedBatches)
    failures.push(`batches formed while disabled: ${facts.confirmedBatches}`);
  if (!finished) return failures;
  const equal = (name: string, actual: number | undefined, wanted: number) => {
    if (actual !== wanted)
      failures.push(`${name}: ${actual}, expected ${wanted}`);
  };
  equal('created orders', counts.created, expected.created);
  equal('delivered orders', counts.delivered, expected.delivered);
  equal('cancelled orders', counts.cancelled, expected.cancelled);
  equal('backlog', counts.incomplete, 0);
  equal('pending offers', counts.pending, 0);
  equal('active assignments', counts.active, 0);
  equal('occupied slots', facts.occupiedSlots, 0);
  equal('pending dispatch requests', facts.pendingRequests, 0);
  equal('active routes', facts.activeRoutes, 0);
  return failures;
}

/** Names of the checks that fail right now, while the workload is running. */
export async function liveViolations(db: Db, capacity: number) {
  const core = await reconcile(db);
  const extra = await inspect(db, capacity);
  return Object.entries({ ...core.violations, ...extra.violations }).flatMap(
    ([name, count]) => (count ? [`${name}: ${count}`] : []),
  );
}

export async function sqlTotals(db: Db) {
  const { rows } = await sql<{
    calls: number;
    total_ms: number;
  }>`SELECT sum(calls)::int AS calls,round(sum(total_exec_time)::numeric,1)::float8 AS total_ms FROM pg_stat_statements`.execute(
    db,
  );
  // Statement text is parameterized, so it carries no values.
  const { rows: slowest } = await sql<{
    statement: string;
    calls: number;
    mean_ms: number;
    max_ms: number;
  }>`SELECT left(regexp_replace(query,'\\s+',' ','g'),90) AS statement,calls::int,
      round(mean_exec_time::numeric,2)::float8 AS mean_ms,round(max_exec_time::numeric,1)::float8 AS max_ms
    FROM pg_stat_statements WHERE query ~* '^\\s*(select|insert|update|delete|with)'
    ORDER BY max_exec_time DESC LIMIT 5`.execute(db);
  return { ...rows[0]!, slowest };
}

export async function sessions(db: Db) {
  const { rows } = await sql<{
    total: number;
    active: number;
    lock_waits: number;
  }>`SELECT count(*)::int AS total,count(*) FILTER(WHERE state='active')::int AS active,
    count(*) FILTER(WHERE wait_event_type='Lock')::int AS lock_waits
    FROM pg_stat_activity WHERE backend_type='client backend' AND pid<>pg_backend_pid()`.execute(
    db,
  );
  return rows[0]!;
}
