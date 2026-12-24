import { sql } from 'kysely';

// The active rider index bounds the lookup. Only the customer's prefix
// contributes distances. Coordinates and partner identities stay in SQL.
export const routeEvidence = sql`
  SELECT jsonb_build_object(
    'version', r.version,
    'meters', sum(ST_Distance(leg.origin, leg.destination, true)),
    'pickups', count(*) FILTER (WHERE leg.stop IN ('PA','PB')),
    'handoffs', count(*) FILTER (WHERE leg.stop IN ('DA','DB'))
  ) AS prefix
  FROM rider_routes r
  JOIN orders a ON a.id = r.order_a
  JOIN orders b ON b.id = r.order_b
  CROSS JOIN LATERAL (
    SELECT stop, position, destination,
      lag(destination, 1, l.position) OVER (ORDER BY position) AS origin
    FROM unnest(r.stops) WITH ORDINALITY AS seq(stop, position)
    CROSS JOIN LATERAL (SELECT CASE stop
      WHEN 'PA' THEN a.pickup_location WHEN 'PB' THEN b.pickup_location
      WHEN 'DA' THEN a.delivery_location WHEN 'DB' THEN b.delivery_location
    END AS destination) point
    WHERE position <= array_position(r.stops, CASE WHEN o.id = a.id THEN 'DA' ELSE 'DB' END)
  ) leg
  WHERE live.fresh AND r.rider_id = f.rider_id AND r.state = 'ACTIVE'
    AND o.id IN (a.id,b.id)
    AND a.payment_status = 'SUCCEEDED' AND b.payment_status = 'SUCCEEDED'
    AND a.status IN ('READY','PICKED_UP') AND b.status IN ('READY','PICKED_UP')
    AND ('PA' = ANY(r.stops)) = (a.status = 'READY')
    AND ('PB' = ANY(r.stops)) = (b.status = 'READY')
    AND EXISTS (SELECT 1 FROM (
      SELECT other.order_id FROM dispatch_offers other
      WHERE other.rider_id = f.rider_id AND other.slot_limit IS NOT NULL
        AND other.state = 'ACCEPTED' AND other.accepted_at IS NOT NULL
      LIMIT 3
    ) assigned HAVING count(*) = 2 AND bool_and(assigned.order_id IN (a.id,b.id)))
  GROUP BY r.version
`;
