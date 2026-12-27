import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../../src/db/database.ts';
import { insertActors } from '../../src/identity/actors.ts';

type Db = Kysely<DatabaseTables>;
const origin = { lat: 23.0225, lng: 72.5714 };
const placement = { origin, meters: 0, bearingRadians: 0 };

export async function seedDispatch(
  db: Db,
  count: number,
  capacity = 2,
  restaurants = 1,
) {
  const riders = Array.from({ length: count }, () => randomUUID()).sort();
  const customer = randomUUID();
  const admin = {
    id: randomUUID(),
    role: 'ADMIN',
    eval_batch_id: null,
  } as const;
  await db.transaction().execute((tx) =>
    insertActors(tx, [
      admin,
      {
        id: customer,
        role: 'CUSTOMER',
        eval_batch_id: null,
        placement: { ...placement, meters: 10000 },
      },
      ...Array.from({ length: restaurants }, (_, i) => ({
        id: randomUUID(),
        role: 'RESTAURANT' as const,
        eval_batch_id: null,
        placement: { origin, meters: i * 90, bearingRadians: i * 2 },
      })),
      ...riders.map((id) => ({
        id,
        role: 'RIDER' as const,
        capacity,
        eval_batch_id: null,
      })),
    ]),
  );
  await sql`INSERT INTO rider_locations (rider_id,position,received_at)
    SELECT actor_id, ST_Project(ST_Point(72.5714,23.0225,4326)::geography,
      (row_number() OVER (ORDER BY actor_id) * 10)::float8, 0::float8), statement_timestamp()
    FROM rider_profiles`.execute(db);
  return { riders, customer, admin };
}

// Isolated fixtures only. Backfill a paid READY batch in one commit so
// workers see the entire burst at once, including payment and READY evidence.
export async function readyOrders(db: Db, count = 1) {
  return db.transaction().execute(async (tx) => {
    const batch = await sql<{ id: string }>`
      WITH stores AS (SELECT *, row_number() OVER (ORDER BY actor_id) AS n FROM restaurant_profiles)
      INSERT INTO orders (id,customer_id,restaurant_id,pickup_location,delivery_location,total,status,payment_status,version)
      SELECT gen_random_uuid(), c.actor_id, s.actor_id, s.pickup_location,c.default_delivery_location,100,'READY','SUCCEEDED',3
      FROM generate_series(1,${count}::int) i CROSS JOIN customer_profiles c
      JOIN stores s ON true
      WHERE s.n = 1 + (i-1) % (SELECT count(*) FROM stores)
      RETURNING id`.execute(tx);
    const ids = batch.rows.map((row) => row.id);
    await sql`INSERT INTO payment_events (event_id,order_id,event_type,amount,after_cancellation)
      SELECT id::text,id,'payment.succeeded',total,false FROM orders WHERE id = ANY(${ids}::uuid[])`.execute(
      tx,
    );
    await sql`INSERT INTO order_events (order_id,sequence,previous_status,status,actor_id,occurred_at)
      SELECT id,3,'ACCEPTED','READY',restaurant_id,statement_timestamp() FROM orders WHERE id = ANY(${ids}::uuid[])`.execute(
      tx,
    );
    await sql`INSERT INTO dispatch_requests (order_id,ready_sequence,created_at)
      SELECT order_id,sequence,occurred_at FROM order_events WHERE order_id = ANY(${ids}::uuid[])`.execute(
      tx,
    );
    return ids.sort();
  });
}

// Upgrade fixtures start on an older schema, which this revision of dispatch
// no longer supports. Reserve every request for the only rider instead.
export async function reserveDirectly(db: Db) {
  await sql`INSERT INTO dispatch_offers
      (order_id,rider_id,attempt,slot,slot_limit,state,created_at,expires_at)
    SELECT q.order_id,p.actor_id,1,q.n,p.capacity,'PENDING',
      q.at,q.at+interval '30 seconds'
    FROM (
      SELECT order_id,n,statement_timestamp()+interval '1 millisecond'*(n-10) AS at FROM (
        SELECT order_id,row_number() OVER (ORDER BY order_id)::int AS n FROM dispatch_requests
      ) numbered
    ) q
    CROSS JOIN rider_profiles p`.execute(db);
}
