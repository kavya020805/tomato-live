import { sql } from 'kysely';
import { seedDispatch, readyOrders } from '../test/support/dispatch.ts';
import { evidenceQuery, readPressure } from '../src/surge/evidence.ts';
import { cleanupQuery, priorityQuery } from '../src/dispatch/claim.ts';
import { candidateQuery } from '../src/dispatch/reserve.ts';
import { start, finish, type Db } from './bench-stack.ts';

const report: Record<string, unknown> = {};
const errors: Record<string, number> = {};
let db: Db | undefined;
try {
  db = await start(false, false, false, true);
  const { riders } = await seedDispatch(db, 100, 2, 10);
  report.step = 'active';
  const ids = await readyOrders(db, 300);
  await sql`UPDATE orders SET pickup_location=ST_Point(0.001,0,4326)::geography;
    UPDATE rider_locations SET position=ST_Point(0.010,0,4326)::geography`.execute(
    db,
  );
  // Synthetic closed requests and expired attempts for planner statistics only.
  // Use bounded inserts to keep each history load within the normal timeout.
  report.step = 'history';
  for (let i = 0; i < 20; i++) {
    report.batch = i;
    await sql`WITH inserted AS (
      INSERT INTO orders(id,customer_id,restaurant_id,pickup_location,delivery_location,total,status,payment_status,version)
      SELECT gen_random_uuid(),c.actor_id,s.actor_id,s.pickup_location,c.default_delivery_location,100,'CANCELLED','SUCCEEDED',4
      FROM generate_series(1,1000) CROSS JOIN customer_profiles c CROSS JOIN (SELECT * FROM restaurant_profiles LIMIT 1) s
      RETURNING id,restaurant_id
    ), events AS (
      INSERT INTO order_events(order_id,sequence,previous_status,status,actor_id,occurred_at)
      SELECT id,3,'ACCEPTED','READY',restaurant_id,statement_timestamp()-interval '1 day' FROM inserted
      RETURNING order_id,sequence,occurred_at
    ), requests AS (
      INSERT INTO dispatch_requests(order_id,ready_sequence,created_at,invalidated_at)
      SELECT order_id,sequence,occurred_at,statement_timestamp() FROM events RETURNING order_id,created_at
    )
    INSERT INTO dispatch_offers(order_id,rider_id,attempt,slot,created_at,expires_at,state,resolved_at)
    SELECT order_id,${riders[0]},1,1,created_at,created_at+interval '30 seconds','EXPIRED',created_at+interval '30 seconds'
    FROM requests`.execute(db);
  }
  for (const table of [
    'dispatch_requests',
    'dispatch_offers',
    'rider_locations',
    'rider_profiles',
    'actors',
  ] as const) {
    report.step = table;
    await sql`ANALYZE ${sql.table(table)}`.execute(db);
  }
  // The claim filters on these columns. Avoid building unused geography statistics.
  report.step = 'orders';
  await sql`ANALYZE orders (id,status,payment_status,version)`.execute(db);
  await sql`UPDATE rider_locations SET received_at=statement_timestamp()`.execute(
    db,
  );
  report.step = 'snapshot';
  const snapshot = await readPressure(db);
  report.waiting = snapshot.total_waiting_orders;
  report.boosted = snapshot.priority.size;
  report.slots = snapshot.unique_available_slots;
  for (const [key, query] of [
    ['evidence', evidenceQuery()],
    ['priority', priorityQuery(snapshot.priority)],
    ['cleanup', cleanupQuery],
    ['rider', candidateQuery(ids[0]!, 3000)],
  ] as const) {
    report.step = key;
    for (let i = 0; i < 2; i++) {
      const { rows } = await sql<{
        'QUERY PLAN': string;
      }>`EXPLAIN (ANALYZE,BUFFERS) ${query}`.execute(db);
      report[key] = rows.map((row) => row['QUERY PLAN']);
    }
  }
} catch (error) {
  errors.failed = 1;
  if (error instanceof Error && 'code' in error)
    console.error('Plan failure code', error.code);
  console.error(
    'Plan checks failed',
    error instanceof Error ? error.name : 'unknown',
  );
} finally {
  await db?.destroy();
  finish(report, errors);
}
