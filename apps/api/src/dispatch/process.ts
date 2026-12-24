import { sql, type Kysely, type Transaction } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { claim, PriorityFailure } from './claim.ts';
import type { Snapshot } from '../surge/policy.ts';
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
  telemetry?: { snapshot?: Snapshot | undefined; observe: Observe },
) {
  let preview: Record<string, unknown> | undefined;
  let decision: Record<string, unknown> | undefined;
  const run = (snapshot?: Snapshot) =>
    db
      .transaction()
      .setIsolationLevel('read committed')
      .execute(async (tx) => {
        const start = performance.now();
        const job = await claim(tx, snapshot);
        const claimMs = performance.now() - start;
        if (job && telemetry)
          decision = {
            claimMs,
            boost: job.boost,
            changed: job.changed,
            waitSeconds: job.wait_seconds,
            cleanupSeconds: job.cleanup_seconds,
            ageMs: snapshot ? performance.now() - snapshot.started : undefined,
          };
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
        const started = performance.now();
        const { outcome, rider } = await reserve(tx, job.id, radius);
        if (decision) decision.reserveMs = performance.now() - started;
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
  const result = await run(telemetry?.snapshot).catch((error: unknown) => {
    if (!(error instanceof PriorityFailure)) throw error;
    telemetry?.observe({ fallback: 'claim' });
    return run();
  });
  if (decision) telemetry?.observe({ ...decision, outcome: result });
  if (preview) observe?.(preview);
  return result;
}
