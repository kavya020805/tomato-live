import { sql, type Kysely, type Transaction } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { reserve } from './reserve.ts';

import { assess, type Observe } from '../batching/service.ts';
import type { Policy } from '../batching/planner.ts';

export function cancelOffers(tx: Transaction<DatabaseTables>, orderId: string) {
  return sql`UPDATE dispatch_offers
    SET state = 'CANCELLED', resolved_at = statement_timestamp(), slot_limit = NULL
    WHERE order_id = ${orderId} AND slot_limit IS NOT NULL`.execute(tx);
}

export async function processOne(
  db: Kysely<DatabaseTables>,
  radius: number,
  policy: Policy | null = null,
  observe?: Observe,
) {
  let preview: Record<string, unknown> | undefined;
  const result = await db
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (tx) => {
      const {
        rows: [job],
      } = await sql<{ id: string }>`
        SELECT o.id FROM dispatch_requests q JOIN orders o ON o.id = q.order_id
        WHERE q.invalidated_at IS NULL AND q.assigned_at IS NULL AND q.next_attempt_at <= statement_timestamp()
          AND o.status = 'READY' AND o.payment_status = 'SUCCEEDED' AND o.version = q.ready_sequence
        ORDER BY q.next_attempt_at, q.created_at, q.order_id
        LIMIT 1 FOR UPDATE OF o SKIP LOCKED
      `.execute(tx);
      if (!job) return 'idle';
      // A competing worker could have committed between the scan and order lock.
      const {
        rows: [due],
      } = await sql<{ pending: boolean; expired: boolean | null }>`
        SELECT d.offer_id IS NOT NULL AS pending, d.expires_at <= statement_timestamp() AS expired
        FROM dispatch_requests q LEFT JOIN dispatch_offers d
          ON d.order_id = q.order_id AND d.slot_limit IS NOT NULL AND d.state = 'PENDING'
        WHERE q.order_id = ${job.id} AND q.invalidated_at IS NULL AND q.assigned_at IS NULL AND q.next_attempt_at <= statement_timestamp()
        FOR UPDATE OF q
      `.execute(tx);
      if (!due) return 'stale';

      if (due.pending) {
        if (!due.expired) {
          // Repair an early wake-up without releasing a valid reservation.
          await sql`
            UPDATE dispatch_requests q SET next_attempt_at = d.expires_at FROM dispatch_offers d
            WHERE q.order_id = ${job.id} AND d.order_id = q.order_id AND d.slot_limit IS NOT NULL AND d.state = 'PENDING'
          `.execute(tx);
          return 'rescheduled';
        }
        await sql`
          UPDATE dispatch_offers SET state = 'EXPIRED', resolved_at = statement_timestamp(), slot_limit = NULL
          WHERE order_id = ${job.id} AND slot_limit IS NOT NULL AND state = 'PENDING'
        `.execute(tx);
        // The deadline is already due. Commit release before the next claim.
        return 'expired';
      }
      const { outcome, rider } = await reserve(tx, job.id, radius);
      if (policy && rider)
        preview = await assess(tx, rider, job.id, policy, true);
      if (outcome !== 'offered') {
        const contention = outcome === 'contended';
        await sql`UPDATE dispatch_requests SET
        next_attempt_at = statement_timestamp() + CASE WHEN ${contention} THEN interval '100 milliseconds'
          WHEN misses >= 2 THEN interval '1 second' * (1.5 + random() * 0.5)
          ELSE interval '500 milliseconds' * (1 << misses) END,
        misses = CASE WHEN ${contention} THEN misses ELSE least(misses + 1, 4) END
        WHERE order_id = ${job.id}`.execute(tx);
      }
      return outcome;
    });
  if (preview) observe?.(preview);
  return result;
}
