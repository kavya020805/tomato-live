import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { maxOrdersPerSession } from '../demo/model.ts';
import { cancelOffers } from '../dispatch/process.ts';
import { geography } from '../identity/actors.ts';
import type { Actor } from '../identity/model.ts';
import { readCustomerOrderState, trackingEta } from '../tracking/state.ts';
import { normalizeCreation } from './input.ts';
import type { OrderStatus, OrderTables } from './model.ts';
import { OrderError, planTransition, requireOrderAccess } from './policy.ts';
import type { CreateBody, OrderResponse } from './schemas.ts';

import { advance, type Observe } from '../batching/service.ts';

type Database = Kysely<DatabaseTables>;
type Order = Selectable<OrderTables['orders']>;

function byId(db: Database, id: string) {
  return db.selectFrom('orders').selectAll().where('id', '=', id);
}

function orderItems(db: Database, id: string) {
  return db
    .selectFrom('order_items')
    .select(['name', 'quantity', 'unit_price'])
    .where('order_id', '=', id)
    .orderBy('position')
    .execute();
}

function orderResponse(
  order: Pick<
    Order,
    | 'id'
    | 'status'
    | 'total'
    | 'restaurant_id'
    | 'payment_status'
    | 'currency'
    | 'created_at'
    | 'updated_at'
    | 'refund_required'
  >,
  items: OrderResponse['items'],
  riderId?: string,
): OrderResponse {
  return {
    id: order.id,
    ...(riderId ? { rider_id: riderId } : {}),
    status: order.status,
    total: order.total,
    restaurant_id: order.restaurant_id,
    payment_status: order.payment_status,
    currency: order.currency,
    items,
    created_at: order.created_at.toISOString(),
    updated_at: order.updated_at.toISOString(),
    refund_required: order.refund_required,
  };
}

function creationResponse(
  order: Order,
  items: OrderResponse['items'],
): OrderResponse {
  return orderResponse(
    {
      ...order,
      status: 'PLACED',
      payment_status: 'PENDING',
      updated_at: order.created_at,
      refund_required: false,
    },
    items,
  );
}

// A demonstration customer can only order inside an open session, and only a
// few times. The row lock serializes the count with session cleanup.
async function admitDemoOrder(
  tx: Transaction<DatabaseTables>,
  session: string,
  customerId: string,
) {
  const open = await sql`
    SELECT FROM demo_sessions WHERE id = ${session} AND closed_at IS NULL
      AND expires_at > statement_timestamp() FOR UPDATE`.execute(tx);
  if (!open.rows.length) throw new OrderError('FORBIDDEN');
  // This order already holds its key, and customers have no other index.
  const { placed } = await tx
    .selectFrom('order_creation_keys')
    .select(sql<number>`count(*)::int`.as('placed'))
    .where('customer_id', '=', customerId)
    .executeTakeFirstOrThrow();
  if (placed > maxOrdersPerSession) throw new OrderError('DEMO_ORDER_LIMIT');
}

async function locations(
  tx: Transaction<DatabaseTables>,
  customerId: string,
  input: ReturnType<typeof normalizeCreation>,
) {
  const restaurant = await tx
    .selectFrom('restaurant_profiles as profile')
    .innerJoin('actors as actor', 'actor.id', 'profile.actor_id')
    .select(['profile.pickup_location', 'actor.demo_session_id'])
    .where('profile.actor_id', '=', input.restaurant_id)
    .where('actor.active', '=', true)
    .executeTakeFirst();
  if (!restaurant) throw new OrderError('RESTAURANT_NOT_FOUND');

  const customer = await tx
    .selectFrom('customer_profiles as profile')
    .innerJoin('actors as actor', 'actor.id', 'profile.actor_id')
    .select(['profile.default_delivery_location', 'actor.demo_session_id'])
    .where('profile.actor_id', '=', customerId)
    .executeTakeFirst();
  if (!customer)
    throw new OrderError('VALIDATION_ERROR', 'A customer profile is required.');
  // Demonstrations and everyone else cannot see each other's restaurants.
  const session = customer.demo_session_id;
  if (restaurant.demo_session_id !== session)
    throw new OrderError('RESTAURANT_NOT_FOUND');
  if (session) await admitDemoOrder(tx, session, customerId);
  const delivery = input.delivery_location
    ? geography(input.delivery_location)
    : customer.default_delivery_location;
  if (!delivery)
    throw new OrderError(
      'VALIDATION_ERROR',
      'Supply a delivery location or set a customer default.',
    );
  return {
    pickup_location: restaurant.pickup_location,
    delivery_location: delivery,
  };
}

export async function createOrder(
  db: Database,
  customerId: string,
  key: string,
  body: CreateBody,
) {
  const input = normalizeCreation(body);
  return db
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (tx) => {
      const id = randomUUID();
      const inserted = await tx
        .insertInto('order_creation_keys')
        .values({
          customer_id: customerId,
          idempotency_key: key,
          order_id: id,
          request_digest: input.digest,
        })
        .onConflict((conflict) =>
          conflict.columns(['customer_id', 'idempotency_key']).doNothing(),
        )
        .returning('order_id')
        .executeTakeFirst();
      if (!inserted) {
        // A conflicting row may have committed after INSERT took its snapshot.
        const existing = await tx
          .selectFrom('order_creation_keys')
          .select(['order_id', 'request_digest'])
          .where('customer_id', '=', customerId)
          .where('idempotency_key', '=', key)
          .executeTakeFirstOrThrow();
        if (!existing.request_digest.equals(input.digest))
          throw new OrderError('IDEMPOTENCY_CONFLICT');
        const order = await byId(
          tx,
          existing.order_id,
        ).executeTakeFirstOrThrow();
        return {
          replayed: true,
          order: creationResponse(order, await orderItems(tx, order.id)),
        };
      }

      const snapshots = await locations(tx, customerId, input);
      const order = await tx
        .insertInto('orders')
        .values({
          id,
          customer_id: customerId,
          restaurant_id: input.restaurant_id,
          total: input.total,
          ...snapshots,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      if (input.items.length) {
        await tx
          .insertInto('order_items')
          .values(
            input.items.map((item, index) => ({
              ...item,
              order_id: id,
              position: index + 1,
            })),
          )
          .execute();
      }
      await tx
        .insertInto('order_events')
        .values({
          order_id: id,
          sequence: order.version,
          previous_status: null,
          status: order.status,
          actor_id: customerId,
          occurred_at: order.created_at,
          reason: null,
        })
        .execute();
      return { replayed: false, order: creationResponse(order, input.items) };
    });
}

export async function readOrder(db: Database, id: string, actor: Actor) {
  if (actor.role === 'CUSTOMER') {
    const row = await readCustomerOrderState(db, {
      orderId: id,
      actorId: actor.id,
    });
    if (!row) throw missingOrder(actor);
    const { state, items } = row;
    return {
      ...orderResponse(
        { ...row, status: state.status, payment_status: state.payment_status },
        items,
        state.rider_id ?? undefined,
      ),
      eta: trackingEta(state),
    };
  }
  const order = await byId(db, id)
    .select(
      sql<string | null>`(
    SELECT rider_id FROM dispatch_offers WHERE order_id = orders.id
      AND slot_limit IS NOT NULL AND state = 'ACCEPTED'
  )`.as('rider_id'),
    )
    .executeTakeFirst();
  if (!order) throw missingOrder(actor);
  const assignment = order.rider_id
    ? { orderId: order.id, riderId: order.rider_id, active: true }
    : undefined;
  requireOrderAccess(order, actor, assignment);
  return orderResponse(order, await orderItems(db, id), assignment?.riderId);
}

function missingOrder(actor: Actor) {
  return new OrderError(
    actor.role === 'RIDER' ? 'ASSIGNMENT_REQUIRED' : 'ORDER_NOT_FOUND',
  );
}

export async function transitionOrder(
  db: Database,
  id: string,
  actor: Actor,
  status: OrderStatus,
  reason?: string,
  observe?: Observe,
) {
  let routeChange: Record<string, unknown> | undefined;
  const response = await db
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (tx) => {
      // Payment and dispatch writers acquire this order lock before related rows.
      const query = byId(tx, id);
      // Only rider writes and admin cancellation can wait for a profile.
      // Let a concurrent route insert take its FK lock on this order.
      const order = await (
        actor.role === 'RIDER' || actor.role === 'ADMIN'
          ? query.forNoKeyUpdate()
          : query.forUpdate()
      ).executeTakeFirst();
      if (!order) throw missingOrder(actor);
      // A fresh statement sees an acceptance that committed during the order lock wait.
      const assigned =
        actor.role === 'RIDER' ||
        (actor.role === 'ADMIN' &&
          status === 'CANCELLED' &&
          order.status === 'READY');
      const assignment = assigned
        ? (
            await sql<{ orderId: string; riderId: string; active: boolean }>`
        SELECT d.order_id AS "orderId", d.rider_id AS "riderId", true AS active
        FROM dispatch_offers d JOIN rider_profiles p ON p.actor_id = d.rider_id
        WHERE d.order_id = ${id} AND d.slot_limit IS NOT NULL AND d.state = 'ACCEPTED'
          AND (${actor.role === 'ADMIN'} OR d.rider_id = ${actor.id})
        FOR NO KEY UPDATE OF p
      `.execute(tx)
          ).rows[0]
        : undefined;
      const change = planTransition(order, actor, status, reason, assignment);
      const rider = assignment?.riderId;
      const updated = await tx
        .updateTable('orders')
        .set({
          status,
          version: order.version + 1,
          refund_required: change.refundRequired,
          updated_at: sql<Date>`statement_timestamp()`,
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();

      await tx
        .insertInto('order_events')
        .values({
          order_id: id,
          sequence: updated.version,
          previous_status: order.status,
          status,
          actor_id: actor.id,
          occurred_at: updated.updated_at,
          reason: change.reason,
        })
        .execute();

      if (status === 'READY') {
        await tx
          .insertInto('dispatch_requests')
          .values({
            order_id: id,
            ready_sequence: updated.version,
            created_at: updated.updated_at,
            invalidated_at: null,
          })
          .execute();
      }
      if (status === 'CANCELLED' && order.status === 'READY') {
        const request = await tx
          .updateTable('dispatch_requests')
          .set({ invalidated_at: updated.updated_at })
          .where('order_id', '=', id)
          .where('invalidated_at', 'is', null)
          .returning('assigned_at')
          .executeTakeFirstOrThrow();
        const released = await cancelOffers(tx, id);
        if (request.assigned_at && released.numAffectedRows !== 1n)
          throw new Error('Missing cancelled assignment');
      }
      if (status === 'DELIVERED') {
        const released =
          await sql`UPDATE dispatch_offers SET state = 'COMPLETED',
            resolved_at = clock_timestamp(), slot_limit = NULL
          WHERE order_id = ${id} AND rider_id = ${actor.id}
            AND slot_limit IS NOT NULL AND state = 'ACCEPTED'
          RETURNING offer_id`.execute(tx);
        if (!released.rows.length) throw new Error('Missing active assignment');
      }
      if (
        rider &&
        (status === 'PICKED_UP' ||
          status === 'DELIVERED' ||
          status === 'CANCELLED')
      )
        routeChange = await advance(tx, rider, id, status);
      return orderResponse(
        updated,
        await orderItems(tx, id),
        status === 'PICKED_UP' ? assignment?.riderId : undefined,
      );
    });
  if (routeChange) observe?.(routeChange);
  return response;
}
