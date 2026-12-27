import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Transaction } from 'kysely';
import { advance } from '../batching/service.ts';
import type { DatabaseTables } from '../db/database.ts';
import { cancelOffers } from '../dispatch/process.ts';
import { insertActors } from '../identity/actors.ts';
import type { OrderStatus, PaymentStatus } from '../orders/model.ts';
import { terminal } from '../tracking/state.ts';
import { endedReason, places } from './model.ts';

type Db = Kysely<DatabaseTables>;
type Tx = Transaction<DatabaseTables>;

export const riderCapacity = 2;

/** Creates one isolated set of actors, or null if every place is taken. */
export function createSession(db: Db, seconds: number, maxSessions: number) {
  return db.transaction().execute(async (tx) => {
    // Serialize the count with the insert across every API process.
    await sql`SELECT pg_advisory_xact_lock(765502452)`.execute(tx);
    const id = randomUUID();
    const {
      rows: [session],
    } = await sql<{ expires_at: Date }>`
      INSERT INTO demo_sessions (id, expires_at)
      SELECT ${id}::uuid, statement_timestamp() + make_interval(secs => ${seconds})
      WHERE (SELECT count(*) FROM demo_sessions
        WHERE closed_at IS NULL AND expires_at > statement_timestamp()) < ${maxSessions}
      RETURNING expires_at`.execute(tx);
    if (!session) return null;
    const actor = () => ({
      id: randomUUID(),
      eval_batch_id: null,
      demo_session_id: id,
    });
    const at = (origin: { lat: number; lng: number }) => ({
      origin,
      meters: 0,
      bearingRadians: 0,
    });
    const customer = {
      ...actor(),
      role: 'CUSTOMER' as const,
      placement: at(places.customer),
    };
    const restaurant = {
      ...actor(),
      role: 'RESTAURANT' as const,
      placement: at(places.restaurant),
    };
    const rider = {
      ...actor(),
      role: 'RIDER' as const,
      capacity: riderCapacity,
    };
    await insertActors(tx, [customer, restaurant, rider]);
    return {
      id,
      expires_at: session.expires_at,
      customer,
      restaurant,
      rider,
    };
  });
}

/** The open session an actor belongs to. Ordinary actors have none. */
export async function openSessionOf(db: Db, actorId: string) {
  const { rows } = await sql<{ id: string }>`
    SELECT s.id FROM actors a JOIN demo_sessions s ON s.id = a.demo_session_id
    WHERE a.id = ${actorId} AND s.closed_at IS NULL
      AND s.expires_at > statement_timestamp()`.execute(db);
  return rows[0]?.id;
}

/** Amount and state come from the stored order, never from the request. */
export async function payableOrder(db: Db, orderId: string, customer: string) {
  const { rows } = await sql<{
    id: string;
    total: number;
    status: OrderStatus;
    payment_status: PaymentStatus;
  }>`
    SELECT o.id, o.total, o.status, o.payment_status
    FROM orders o
    JOIN actors c ON c.id = o.customer_id
    JOIN actors r ON r.id = o.restaurant_id
    JOIN demo_sessions s ON s.id = c.demo_session_id AND s.id = r.demo_session_id
    WHERE o.id = ${orderId} AND o.customer_id = ${customer}
      AND s.closed_at IS NULL AND s.expires_at > statement_timestamp()`.execute(
    db,
  );
  return rows[0];
}

// People cannot cancel collected food. An abandoned demonstration has nobody
// left to deliver it, so the server closes the order and says why. This never
// records a delivery and only reaches orders of the ended session.
async function abandonOrder(tx: Tx, id: string, session: string) {
  const {
    rows: [order],
  } = await sql<{
    status: 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP';
    version: number;
    restaurant_id: string;
    paid: boolean;
  }>`
    SELECT o.status, o.version, o.restaurant_id, o.payment_status = 'SUCCEEDED' AS paid
    FROM orders o JOIN actors c ON c.id = o.customer_id
    WHERE o.id = ${id} AND c.demo_session_id = ${session}
    FOR NO KEY UPDATE OF o`.execute(tx);
  if (!order || terminal(order.status)) return;
  // Same lock order as an ordinary transition: order, profile, then offers.
  const {
    rows: [assignment],
  } = await sql<{ rider: string }>`
    SELECT d.rider_id AS rider
    FROM dispatch_offers d JOIN rider_profiles p ON p.actor_id = d.rider_id
    WHERE d.order_id = ${id} AND d.slot_limit IS NOT NULL AND d.state = 'ACCEPTED'
    FOR NO KEY UPDATE OF p`.execute(tx);
  const updated = await tx
    .updateTable('orders')
    .set({
      status: 'CANCELLED',
      version: order.version + 1,
      refund_required: order.paid,
      updated_at: sql<Date>`statement_timestamp()`,
    })
    .where('id', '=', id)
    .returning(['version', 'updated_at'])
    .executeTakeFirstOrThrow();
  await tx
    .insertInto('order_events')
    .values({
      order_id: id,
      sequence: updated.version,
      previous_status: order.status,
      status: 'CANCELLED',
      actor_id: order.restaurant_id,
      occurred_at: updated.updated_at,
      reason: endedReason,
    })
    .execute();
  await tx
    .updateTable('dispatch_requests')
    .set({ invalidated_at: updated.updated_at })
    .where('order_id', '=', id)
    .where('invalidated_at', 'is', null)
    .execute();
  await cancelOffers(tx, id);
  if (assignment) await advance(tx, assignment.rider, id, 'CANCELLED');
}

// Creation keys are the only index from a customer to their orders.
const openOrders = (session: string) => sql`
  FROM actors c JOIN order_creation_keys k ON k.customer_id = c.id
  JOIN orders o ON o.id = k.order_id
  WHERE c.demo_session_id = ${session}
    AND o.status NOT IN ('DELIVERED', 'CANCELLED')`;

/** Finishes a session whose time is over. Safe to repeat and to race. */
export async function closeSession(db: Db, session: string) {
  const { rows: open } = await sql<{ id: string }>`
    SELECT o.id ${openOrders(session)} ORDER BY o.id`.execute(db);
  for (const { id } of open)
    await db
      .transaction()
      .setIsolationLevel('read committed')
      .execute((tx) => abandonOrder(tx, id, session));
  return db.transaction().execute(async (tx) => {
    // Order creation takes this lock too, so none can slip in unseen.
    const { rows } = await sql`
      SELECT FROM demo_sessions WHERE id = ${session} AND closed_at IS NULL
        AND expires_at <= statement_timestamp() FOR UPDATE`.execute(tx);
    if (!rows.length) return false;
    const { rows: left } = await sql`
      SELECT ${openOrders(session)} LIMIT 1`.execute(tx);
    if (left.length) return false;
    await sql`UPDATE actors SET active = false
      WHERE demo_session_id = ${session} AND active`.execute(tx);
    await sql`UPDATE demo_sessions SET closed_at = statement_timestamp()
      WHERE id = ${session}`.execute(tx);
    return true;
  });
}

/** Ends one session early at the request of its own actor. */
export async function endSession(db: Db, session: string) {
  await sql`UPDATE demo_sessions SET expires_at = statement_timestamp()
    WHERE id = ${session} AND closed_at IS NULL
      AND expires_at > statement_timestamp()`.execute(db);
  return closeSession(db, session);
}

const sweepBatch = 20;

export async function closeExpiredSessions(db: Db) {
  const { rows } = await sql<{ id: string }>`
    SELECT id FROM demo_sessions
    WHERE closed_at IS NULL AND expires_at <= statement_timestamp()
    ORDER BY expires_at LIMIT ${sweepBatch}`.execute(db);
  let closed = 0;
  for (const { id } of rows) if (await closeSession(db, id)) closed++;
  return closed;
}
