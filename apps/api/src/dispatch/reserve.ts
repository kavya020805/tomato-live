import { sql, type Transaction } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { onlineRider } from '../location/search.ts';

// Rank every eligible point before LIMIT. The profile lock belongs to the
// outer query, so sorting never locks a set of riders.
export function candidateQuery(orderId: string, radius: number) {
  return sql<{ actor_id: string }>`
    SELECT actor_id FROM rider_profiles
    WHERE actor_id = (
      SELECT l.rider_id
      FROM rider_locations l
      LEFT JOIN LATERAL (
        SELECT h.attempt, h.expires_at FROM dispatch_offers h
        WHERE h.order_id = ${orderId} AND h.rider_id = l.rider_id
        ORDER BY h.attempt DESC LIMIT 1
      ) prior ON true
      WHERE ST_DWithin(l.position, (SELECT pickup_location FROM orders WHERE id = ${orderId}), ${radius}, true)
        AND ${onlineRider}
        -- A demonstration session only ever sees its own riders and orders.
        AND (SELECT a.demo_session_id FROM actors a WHERE a.id = l.rider_id) IS NOT DISTINCT FROM
          (SELECT c.demo_session_id FROM orders o JOIN actors c ON c.id = o.customer_id WHERE o.id = ${orderId})
        AND (prior.attempt IS NULL OR prior.expires_at <= statement_timestamp() - interval '30 seconds')
        AND (SELECT count(*) FROM dispatch_offers d WHERE d.rider_id = l.rider_id AND d.slot_limit IS NOT NULL)
          < (SELECT capacity FROM rider_profiles p WHERE p.actor_id = l.rider_id)
      ORDER BY prior.attempt NULLS FIRST,
        ST_Distance(l.position, (SELECT pickup_location FROM orders WHERE id = ${orderId}), true), l.rider_id
      LIMIT 1
    )
    FOR NO KEY UPDATE
  `;
}

export async function reserve(
  tx: Transaction<DatabaseTables>,
  orderId: string,
  radius: number,
) {
  const rider = (await candidateQuery(orderId, radius).execute(tx)).rows[0]
    ?.actor_id;
  if (!rider) return { outcome: 'unavailable' } as const;

  // Wait for concurrent account/location edits before taking the snapshot
  // used for the slot search, freshness check and offer clock.
  const stable =
    await sql`SELECT a.id FROM actors a JOIN rider_locations l ON l.rider_id = a.id
    WHERE a.id = ${rider} FOR SHARE OF a,l`.execute(tx);

  if (!stable.rows.length) return { outcome: 'contended' } as const;

  const result = await sql<{ order_id: string }>`
    WITH inserted AS (
      INSERT INTO dispatch_offers (order_id, rider_id, attempt, slot, slot_limit, created_at, expires_at)
      SELECT o.id, l.rider_id,
        (SELECT coalesce(max(attempt), 0) + 1 FROM dispatch_offers WHERE order_id = o.id),
        s.n, p.capacity, statement_timestamp(), statement_timestamp() + interval '30 seconds'
      FROM orders o, rider_locations l
      JOIN rider_profiles p ON p.actor_id = l.rider_id
      CROSS JOIN LATERAL generate_series(1, p.capacity) AS s(n)
      WHERE o.id = ${orderId} AND o.status = 'READY' AND o.payment_status = 'SUCCEEDED'
        AND l.rider_id = ${rider} AND ${onlineRider}
        AND ST_DWithin(l.position, o.pickup_location, ${radius}, true)
        AND NOT EXISTS (SELECT FROM dispatch_offers d
          WHERE d.rider_id = l.rider_id AND d.slot = s.n AND d.slot_limit IS NOT NULL)
      ORDER BY s.n LIMIT 1
      RETURNING order_id, expires_at
    )
    UPDATE dispatch_requests q SET next_attempt_at = i.expires_at, misses = 0
    FROM inserted i WHERE q.order_id = i.order_id RETURNING q.order_id
  `.execute(tx);
  return result.rows.length
    ? ({ outcome: 'offered', rider } as const)
    : ({ outcome: 'contended' } as const);
}
