import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../src/db/database.ts';
import { endedReason } from '../src/demo/model.ts';

interface Snapshot {
  counts: Record<string, number>;
  violations: Record<string, number>;
}

// One statement, one snapshot. Never infer a release from the public deadline.
export async function reconcile(db: Kysely<DatabaseTables>) {
  const {
    rows: [snapshot],
  } = await sql<Snapshot>`
 WITH offers AS (
  SELECT d.*,p.capacity,
    max(coalesce(resolved_at,'infinity')) OVER (
      PARTITION BY rider_id,slot ORDER BY created_at,resolved_at NULLS LAST,offer_id
      ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS prior_end
  FROM dispatch_offers d JOIN rider_profiles p ON p.actor_id=d.rider_id
 ), history AS (
  SELECT e.*,a.role,a.demo_session_id,o.customer_id,o.restaurant_id,
    lag(e.status) OVER (PARTITION BY order_id ORDER BY sequence) AS prior,
    row_number() OVER (PARTITION BY order_id ORDER BY sequence) AS step
  FROM order_events e JOIN orders o ON o.id=e.order_id JOIN actors a ON a.id=e.actor_id
 ), facts AS (
  SELECT o.*, q.ready_sequence,q.assigned_at,q.invalidated_at,
    (SELECT count(*) FROM history h WHERE h.order_id=o.id AND h.status='DELIVERED') AS deliveries,
    (SELECT count(*) FROM offers d WHERE d.order_id=o.id AND d.state='COMPLETED') AS completions,
    (SELECT count(*) FROM offers d WHERE d.order_id=o.id AND d.accepted_at IS NOT NULL) AS assignments
  FROM orders o LEFT JOIN dispatch_requests q ON q.order_id=o.id
 )
 SELECT json_build_object(
  'created',count(*),'distinctIds',count(DISTINCT id),
  'placed',count(*) FILTER (WHERE status='PLACED'),
  'accepted',count(*) FILTER (WHERE status='ACCEPTED'),
  'ready',count(*) FILTER (WHERE status='READY'),
  'pickedUp',count(*) FILTER (WHERE status='PICKED_UP'),
  'delivered',count(*) FILTER (WHERE status='DELIVERED'),
  'cancelled',count(*) FILTER (WHERE status='CANCELLED'),
  'paid',count(*) FILTER (WHERE payment_status='SUCCEEDED'),
  'paymentPending',count(*) FILTER (WHERE payment_status='PENDING'),
  'paymentFailed',count(*) FILTER (WHERE payment_status='FAILED'),
  'receipts',(SELECT count(*) FROM payment_events),
  'refundReviews',count(*) FILTER (WHERE refund_required),
  'requests',count(ready_sequence),'offers',(SELECT count(*) FROM offers),
  'pending',(SELECT count(*) FROM offers WHERE state='PENDING'),
  'active',(SELECT count(*) FROM offers WHERE state='ACCEPTED'),
  'completed',(SELECT count(*) FROM offers WHERE state='COMPLETED'),
  'cancelledAssignments',(SELECT count(*) FROM offers WHERE state='CANCELLED' AND accepted_at IS NOT NULL),
  'expired',(SELECT count(*) FROM offers WHERE state='EXPIRED'),
  'incomplete',count(*) FILTER (WHERE status NOT IN ('DELIVERED','CANCELLED'))
 ) AS counts,
 json_build_object(
  'duplicateKeys',(SELECT count(*)-count(DISTINCT (customer_id,idempotency_key)) FROM order_creation_keys),
  'missingKeys',count(*) FILTER (WHERE NOT EXISTS (SELECT FROM order_creation_keys k WHERE k.order_id=f.id AND k.customer_id=f.customer_id)),
  'duplicatePayments',(SELECT count(*)-count(DISTINCT order_id) FROM payment_events),
  'paymentMismatch',count(*) FILTER (WHERE (payment_status='SUCCEEDED') IS DISTINCT FROM
    EXISTS (SELECT FROM payment_events p WHERE p.order_id=f.id AND p.amount=f.total)
    OR (ready_sequence IS NOT NULL AND payment_status<>'SUCCEEDED')),
  'refundMismatch',count(*) FILTER (WHERE refund_required<>(status='CANCELLED' AND payment_status='SUCCEEDED')),
  'missingInitial',count(*) FILTER (WHERE NOT EXISTS (SELECT FROM history h WHERE h.order_id=f.id AND h.sequence=1 AND h.status='PLACED')),
  'wrongTail',count(*) FILTER (WHERE version<>(SELECT count(*) FROM history h WHERE h.order_id=f.id)
    OR NOT EXISTS (SELECT FROM history h WHERE h.order_id=f.id AND h.sequence=f.version AND h.status=f.status)),
  'invalidTransitions',(SELECT count(*) FROM history h WHERE sequence<>step OR previous_status IS DISTINCT FROM prior
   OR NOT coalesce(CASE status
    WHEN 'PLACED' THEN step=1 AND actor_id=customer_id
    WHEN 'ACCEPTED' THEN prior='PLACED' AND actor_id=restaurant_id
    WHEN 'READY' THEN prior='ACCEPTED' AND actor_id=restaurant_id
    WHEN 'CANCELLED' THEN (actor_id=customer_id AND prior='PLACED') OR
       (actor_id=restaurant_id AND prior IN ('PLACED','ACCEPTED')) OR
       (role='ADMIN' AND prior IN ('PLACED','ACCEPTED','READY') AND length(trim(reason))>0) OR
       (actor_id=restaurant_id AND demo_session_id IS NOT NULL AND reason=${endedReason})
    ELSE ((status='PICKED_UP' AND prior='READY') OR (status='DELIVERED' AND prior='PICKED_UP'))
       AND EXISTS (SELECT FROM offers d WHERE d.order_id=h.order_id AND d.rider_id=h.actor_id AND d.accepted_at IS NOT NULL)
    END,false)),
  'deliveryMismatch',count(*) FILTER (WHERE deliveries<>(status='DELIVERED')::int OR deliveries<>completions),
  'missingRequest',(SELECT count(*) FROM history h WHERE h.status='READY' AND NOT EXISTS
    (SELECT FROM dispatch_requests q WHERE q.order_id=h.order_id AND q.ready_sequence=h.sequence)),
  'orphanRequests',(SELECT count(*) FROM dispatch_requests q WHERE NOT EXISTS
    (SELECT FROM history h WHERE h.order_id=q.order_id AND h.sequence=q.ready_sequence AND h.status='READY')),
  'closureMismatch',count(*) FILTER (WHERE (invalidated_at IS NOT NULL)<>(status='CANCELLED' AND ready_sequence IS NOT NULL)
    OR assignments<>(assigned_at IS NOT NULL)::int OR (status='PICKED_UP' AND assignments<>1)),
  'duplicateAssignments',count(*) FILTER (WHERE assignments>1),
  'orphanOffers',(SELECT count(*) FROM offers d LEFT JOIN facts o ON o.id=d.order_id WHERE o.id IS NULL
    OR (d.accepted_at IS NOT NULL AND d.accepted_at IS DISTINCT FROM o.assigned_at)
    OR (d.state='CANCELLED' AND o.status<>'CANCELLED')
    OR (d.state='PENDING' AND (o.status<>'READY' OR o.assigned_at IS NOT NULL OR o.invalidated_at IS NOT NULL))
    OR (d.state='ACCEPTED' AND o.status NOT IN ('READY','PICKED_UP'))),
  'overdue',(SELECT count(*) FROM offers WHERE state='PENDING' AND expires_at<statement_timestamp()-interval '2 seconds'),
  'duplicateOrders',(SELECT count(*)-count(DISTINCT order_id) FROM offers WHERE slot_limit IS NOT NULL),
  'duplicateSlots',(SELECT count(*)-count(DISTINCT (rider_id,slot)) FROM offers WHERE slot_limit IS NOT NULL),
  'overCapacity',(SELECT count(*) FROM (SELECT rider_id FROM offers WHERE slot_limit IS NOT NULL
     GROUP BY rider_id,capacity HAVING count(*)>capacity OR max(slot)>capacity) v),
  'historicalSlotOverlaps',(SELECT count(*) FROM offers WHERE created_at<prior_end AND (resolved_at IS NULL OR resolved_at>created_at))
 ) AS violations FROM facts f
 `.execute(db);
  if (!snapshot) throw new Error('Missing reconciliation');
  return snapshot;
}
