import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';

import { assess, type Observe } from '../batching/service.ts';
import type { Policy } from '../batching/planner.ts';

export async function acceptOffer(
  db: Kysely<DatabaseTables>,
  rider: string,
  offer: string,
  policy: Policy | null,
  observe: Observe,
) {
  let decision: Record<string, unknown> | undefined;
  const response = await db
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (tx) => {
      // Discover the lock key. One snapshot also shows whether this acceptance
      // is already committed and active. Such a retry changes nothing, so it
      // returns before the lock queue and gives its connection back early.
      const hint = await sql<{ order_id: string; held: boolean }>`
        SELECT d.order_id,
          (d.state = 'ACCEPTED' AND d.slot_limit = p.capacity
            AND a.active AND a.role = 'RIDER'
            AND o.payment_status = 'SUCCEEDED' AND o.status IN ('READY', 'PICKED_UP')
            AND q.assigned_at IS NOT NULL AND q.invalidated_at IS NULL
            AND q.ready_sequence + (o.status = 'PICKED_UP')::int = o.version) IS TRUE AS held
        FROM dispatch_offers d
        JOIN orders o ON o.id = d.order_id
        JOIN dispatch_requests q ON q.order_id = d.order_id
        JOIN rider_profiles p ON p.actor_id = d.rider_id
        JOIN actors a ON a.id = d.rider_id
        WHERE d.offer_id = ${offer} AND d.rider_id = ${rider}
      `.execute(tx);
      const id = hint.rows[0]?.order_id;
      if (!id) return 'missing';
      const result = {
        offer_id: offer,
        order_id: id,
        rider_id: rider,
        status: 'ACCEPTED' as const,
      };
      if (hint.rows[0]!.held) return result;
      // Revalidate everything after locking the order.
      const order = await tx
        .selectFrom('orders')
        .select(['status', 'version', 'payment_status'])
        .where('id', '=', id)
        // Route FKs take KEY SHARE on the partner order, compatible with this lock.
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (
        !order ||
        order.payment_status !== 'SUCCEEDED' ||
        (order.status !== 'READY' && order.status !== 'PICKED_UP')
      )
        return 'conflict';

      const job = await tx
        .selectFrom('dispatch_requests')
        .select(['ready_sequence', 'assigned_at'])
        .where('order_id', '=', id)
        .where('invalidated_at', 'is', null)
        .forUpdate()
        .executeTakeFirst();
      if (
        !job ||
        job.ready_sequence + Number(order.status === 'PICKED_UP') !==
          order.version
      )
        return 'conflict';

      const profile = await tx
        .selectFrom('rider_profiles')
        .select('capacity')
        .where('actor_id', '=', rider)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!profile) return 'conflict';
      const actor = await tx
        .selectFrom('actors')
        .select('active')
        .where('id', '=', rider)
        .where('role', '=', 'RIDER')
        .forShare()
        .executeTakeFirst();
      if (!actor?.active) return 'inactive';
      await sql`SELECT FROM rider_locations WHERE rider_id = ${rider} FOR SHARE`.execute(
        tx,
      );
      const locked = await sql<{ state: string }>`
      SELECT state FROM dispatch_offers WHERE offer_id = ${offer} AND rider_id = ${rider}
        AND order_id = ${id} AND slot_limit = ${profile.capacity} FOR UPDATE
    `.execute(tx);
      const state = locked.rows[0]?.state;
      // The first acceptance can commit while this request waits for the order.
      if (state === 'ACCEPTED' && job.assigned_at) return result;
      if (state !== 'PENDING' || job.assigned_at || order.status !== 'READY')
        return 'conflict';

      // Keep the timestamp in PostgreSQL at full precision. All lock waits precede this sample.
      const converted = await sql`
      WITH decision AS MATERIALIZED (SELECT clock_timestamp() AS at)
      UPDATE dispatch_offers d SET state = 'ACCEPTED', accepted_at = t.at
      FROM decision t, rider_locations l
      WHERE d.offer_id = ${offer} AND d.state = 'PENDING' AND d.slot_limit IS NOT NULL
        AND d.created_at <= t.at AND t.at < d.expires_at
        AND l.rider_id = d.rider_id AND l.received_at > t.at - interval '60 seconds'
      RETURNING d.offer_id
    `.execute(tx);
      if (!converted.rows.length) return 'conflict';

      const closed = await sql`
      UPDATE dispatch_requests q SET assigned_at = d.accepted_at FROM dispatch_offers d
      WHERE q.order_id = ${id} AND d.order_id = q.order_id AND d.offer_id = ${offer}
        AND q.assigned_at IS NULL AND q.invalidated_at IS NULL AND d.state = 'ACCEPTED'
      RETURNING q.order_id
    `.execute(tx);
      if (!closed.rows.length)
        throw new Error('Dispatch request was not closed');
      if (profile.capacity > 2 || (profile.capacity === 2 && policy))
        decision = await assess(tx, rider, id, policy, false);
      return result;
    });
  if (decision) observe(decision);
  return response;
}
