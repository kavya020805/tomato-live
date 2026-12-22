import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import type { OrderStatus, PaymentStatus } from '../orders/model.ts';

export interface TrackingKey {
  orderId: string;
  actorId: string;
}

export interface LifecycleEvent {
  sequence: number;
  status: OrderStatus;
  occurred_at: string;
}

export interface TrackingState {
  version: number;
  status: OrderStatus;
  payment_status: PaymentStatus;
  offer_id: string | null;
  rider_id: string | null;
  location: { lat: number; lng: number; received_at: string } | null;
  location_revision: string | null;
  fresh_for_ms: number | null;
  server_time: string;
  history: LifecycleEvent[];
}

export function terminal(status: OrderStatus) {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

export async function readTrackingStates(
  db: Kysely<DatabaseTables>,
  keys: TrackingKey[],
) {
  // One MVCC snapshot for authorization, assignment, history and position.
  // Join even pending orders, but only join a rider through an active offer.
  const { rows } = await sql<{
    active: boolean;
    state: TrackingState | null;
  }>`
    SELECT (customer.id IS NOT NULL) AS active,
      CASE WHEN o.id IS NOT NULL THEN jsonb_build_object(
        'version', o.version, 'status', o.status, 'payment_status', o.payment_status,
        'offer_id', f.offer_id, 'rider_id', f.rider_id,
        'location', CASE WHEN l.received_at IS NOT NULL THEN jsonb_build_object(
          'lat', ST_Y(l.position::geometry), 'lng', ST_X(l.position::geometry),
          'received_at', to_char(l.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ) END,
        'location_revision', ((extract(epoch FROM COALESCE(l.observed_at, l.received_at)) * 1000000)::bigint)::text,
        'fresh_for_ms', extract(epoch FROM (l.received_at + interval '60 seconds' - sample.now)) * 1000,
        'server_time', to_char(sample.now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'history', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('sequence', e.sequence, 'status', e.status,
            'occurred_at', e.occurred_at) ORDER BY e.sequence)
          FROM order_events e WHERE e.order_id = o.id
        ), '[]'::jsonb)
      ) END AS state
    FROM unnest(${keys.map((key) => key.orderId)}::uuid[], ${keys.map((key) => key.actorId)}::uuid[])
      WITH ORDINALITY AS requested(order_id, actor_id, position)
    CROSS JOIN (SELECT statement_timestamp() AS now) sample
    LEFT JOIN actors customer ON customer.id = requested.actor_id AND customer.active AND customer.role = 'CUSTOMER'
    LEFT JOIN orders o ON o.id = requested.order_id AND o.customer_id = customer.id
    LEFT JOIN dispatch_offers f ON f.order_id = o.id AND f.state = 'ACCEPTED' AND f.accepted_at IS NOT NULL
      AND o.status IN ('READY', 'PICKED_UP') AND o.payment_status = 'SUCCEEDED'
    LEFT JOIN actors rider ON rider.id = f.rider_id AND rider.active AND rider.role = 'RIDER'
    LEFT JOIN rider_locations l ON l.rider_id = rider.id AND l.received_at > sample.now - interval '60 seconds'
    ORDER BY requested.position
  `.execute(db);
  return rows;
}
