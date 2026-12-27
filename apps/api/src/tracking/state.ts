import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import {
  estimateDelivery,
  type EtaEvidence,
  type EtaInput,
} from '../eta/estimate.ts';
import { locationFreshSeconds } from '../location/service.ts';
import type { OrderStatus, PaymentStatus } from '../orders/model.ts';
import type { OrderResponse } from '../orders/schemas.ts';
import { routeEvidence } from './route.ts';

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
  eta_evidence: EtaEvidence;
}

export function terminal(status: OrderStatus) {
  return status === 'DELIVERED' || status === 'CANCELLED';
}

export function trackingEtaInput(state: TrackingState): EtaInput {
  const times = Object.fromEntries(
    state.history.map((entry) => [entry.status, entry.occurred_at]),
  );
  return {
    ...state.eta_evidence,
    status: state.status,
    payment: state.payment_status,
    now: state.server_time,
    acceptedAt: times.ACCEPTED,
    readyAt: times.READY,
    pickedUpAt: times.PICKED_UP,
    deliveredAt: times.DELIVERED,
  };
}

export function trackingEta(state: TrackingState) {
  return estimateDelivery(trackingEtaInput(state));
}

type CustomerOrderFields = Pick<
  OrderResponse,
  'id' | 'total' | 'currency' | 'restaurant_id' | 'refund_required' | 'items'
> & { created_at: Date; updated_at: Date };

type AdminWindow = { after?: string; session?: string };
export const windowSize = 100;
export const offerLimit = 100;
interface SupportFields {
  id: string;
  refund_required: boolean;
  receipt: Date | null;
  demo_session: string | null;
  dispatch: {
    offers: number;
    expired: number;
    pending: boolean;
    searching: boolean;
    truncated: boolean;
  };
}

function stateQuery<T = unknown>(
  keys: TrackingKey[] | AdminWindow,
  extra = sql``,
  support = false,
) {
  const source = Array.isArray(keys)
    ? sql`
    FROM unnest(${keys.map((key) => key.orderId)}::uuid[], ${keys.map((key) => key.actorId)}::uuid[])
      WITH ORDINALITY AS requested(order_id, actor_id, position)
    LEFT JOIN actors customer ON customer.id = requested.actor_id AND customer.active AND customer.role = 'CUSTOMER'
    LEFT JOIN orders o ON o.id = requested.order_id AND o.customer_id = customer.id`
    : sql`FROM (SELECT o.* FROM orders o
        WHERE ${
          // Operational evidence never mixes demonstrations with real orders.
          keys.session
            ? sql`o.id IN (SELECT k.order_id FROM order_creation_keys k
                JOIN actors c ON c.id = k.customer_id WHERE c.demo_session_id = ${keys.session}::uuid)`
            : sql`(SELECT c.demo_session_id FROM actors c WHERE c.id = o.customer_id) IS NULL`
        }
        ${keys.after ? sql`AND o.id > ${keys.after}::uuid` : sql``}
        ORDER BY o.id LIMIT ${windowSize + 1}) o`;
  // One MVCC snapshot for authorization, assignment, history and position.
  // Join even pending orders, but only join a rider through an active offer.
  return sql<
    {
      active: boolean;
      state: TrackingState | null;
    } & T
  >`
    SELECT ${Array.isArray(keys) ? sql`(customer.id IS NOT NULL)` : sql`true`} AS active,
      CASE WHEN o.id IS NOT NULL THEN jsonb_build_object(
        'version', o.version, 'status', o.status, 'payment_status', o.payment_status,
        'offer_id', f.offer_id, 'rider_id', f.rider_id,
        'location', CASE WHEN live.fresh THEN jsonb_build_object(
          'lat', ST_Y(l.position::geometry), 'lng', ST_X(l.position::geometry),
          'received_at', to_char(l.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ) END,
        'location_revision', CASE WHEN live.fresh THEN
          ((extract(epoch FROM COALESCE(l.observed_at, l.received_at)) * 1000000)::bigint)::text END,
        'fresh_for_ms', CASE WHEN live.fresh THEN
          extract(epoch FROM (l.received_at + make_interval(secs => ${locationFreshSeconds}) - sample.now)) * 1000 END,
        'server_time', to_char(sample.now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        'eta_evidence', jsonb_build_object(
          'createdAt', o.created_at,
          'paidAt', CASE WHEN ${support ? sql`true` : sql`o.status = 'PLACED'`} AND o.payment_status = 'SUCCEEDED'
            THEN (SELECT processed_at FROM payment_events WHERE order_id = o.id) END,
          'assignedAt', f.accepted_at,
          'deliveryMeters', CASE WHEN o.status IN ('PLACED', 'ACCEPTED', 'READY')
            AND o.payment_status = 'SUCCEEDED' THEN ST_Distance(o.pickup_location, o.delivery_location, true) END,
          'riderLegMeters', CASE WHEN live.fresh THEN
            ST_Distance(l.position, CASE WHEN o.status = 'READY' THEN o.pickup_location ELSE o.delivery_location END, true) END,
          'gps', CASE WHEN live.fresh THEN 'FRESH'
            WHEN f.rider_id IS NOT NULL AND (rider.id IS NULL OR l.received_at IS NOT NULL) THEN 'OFFLINE'
            ELSE 'MISSING' END,
          'movementAt', CASE WHEN live.fresh THEN COALESCE(l.movement_at, l.received_at) END,
          'speedMps', CASE WHEN live.fresh THEN l.speed_mps END,
          'speedSamples', CASE WHEN live.fresh THEN l.speed_samples ELSE 0 END,
          'route', batch.prefix,
          'multipleAssignments', CASE WHEN f.rider_id IS NOT NULL THEN EXISTS (
            SELECT 1 FROM dispatch_offers other WHERE other.rider_id = f.rider_id
              AND other.slot_limit IS NOT NULL AND other.state = 'ACCEPTED' AND other.offer_id <> f.offer_id
          ) ELSE false END
        ),
        'history', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('sequence', e.sequence, 'status', e.status,
            'occurred_at', e.occurred_at) ORDER BY e.sequence)
          FROM order_events e WHERE e.order_id = o.id
        ), '[]'::jsonb)
      ) END AS state
      ${extra}
    ${source}
    CROSS JOIN (SELECT statement_timestamp() AS now) sample
    LEFT JOIN dispatch_offers f ON f.order_id = o.id AND f.slot_limit IS NOT NULL
      AND f.state = 'ACCEPTED' AND f.accepted_at IS NOT NULL
      AND o.status IN ('READY', 'PICKED_UP') AND o.payment_status = 'SUCCEEDED'
    LEFT JOIN actors rider ON rider.id = f.rider_id AND rider.active AND rider.role = 'RIDER'
    LEFT JOIN rider_locations l ON l.rider_id = rider.id
    CROSS JOIN LATERAL (
      SELECT l.received_at > sample.now - make_interval(secs => ${locationFreshSeconds}) AS fresh
    ) live
    LEFT JOIN LATERAL (${routeEvidence}) batch ON live.fresh AND f.rider_id IS NOT NULL
    ORDER BY ${Array.isArray(keys) ? sql`requested.position` : sql`o.id`}
  `;
}

export function supportQuery(scope: TrackingKey | AdminWindow) {
  return stateQuery<SupportFields>(
    'orderId' in scope ? [scope] : scope,
    sql`
    , o.id, o.refund_required, l.received_at AS receipt,
    (SELECT c.demo_session_id FROM actors c WHERE c.id = o.customer_id) AS demo_session,
    (SELECT jsonb_build_object(
      'offers', least(count(*), ${offerLimit}),
      'expired', count(*) FILTER (WHERE state = 'EXPIRED' AND n <= ${offerLimit}),
      'pending', coalesce(bool_or(state = 'PENDING' AND expires_at > sample.now), false),
      'searching', EXISTS (SELECT 1 FROM dispatch_requests d
        WHERE d.order_id=o.id AND d.invalidated_at IS NULL AND d.assigned_at IS NULL),
      'truncated', count(*) > ${offerLimit})
     FROM (SELECT state, expires_at, row_number() OVER (ORDER BY attempt DESC) n
           FROM dispatch_offers WHERE order_id = o.id ORDER BY attempt DESC LIMIT ${offerLimit + 1}) recent
    ) AS dispatch`,
    true,
  );
}

export function trackingStateQuery(keys: TrackingKey[]) {
  return stateQuery(keys);
}

export async function readCustomerOrderState(
  db: Kysely<DatabaseTables>,
  key: TrackingKey,
) {
  const {
    rows: [row],
  } = await stateQuery<CustomerOrderFields>(
    [key],
    sql`
    , o.id, o.total, o.currency, o.restaurant_id, o.refund_required, o.created_at, o.updated_at,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('name', i.name, 'quantity', i.quantity,
      'unit_price', i.unit_price) ORDER BY i.position) FROM order_items i WHERE i.order_id = o.id), '[]'::jsonb) AS items
  `,
  ).execute(db);
  if (!row?.state) return null;
  return { ...row, state: row.state };
}

export async function readTrackingStates(
  db: Kysely<DatabaseTables>,
  keys: TrackingKey[],
) {
  return (await trackingStateQuery(keys).execute(db)).rows;
}
