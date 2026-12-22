import { randomUUID } from 'node:crypto';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { cancelOffers } from '../dispatch/process.ts';
import { geography } from '../identity/actors.ts';
import type { Actor } from '../identity/model.ts';
import { normalizeCreation } from './input.ts';
import type { OrderStatus, OrderTables } from './model.ts';
import { OrderError, planTransition, requireOrderAccess } from './policy.ts';
import type { CreateBody, OrderResponse } from './schemas.ts';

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
  order: Order,
  items: OrderResponse['items'],
): OrderResponse {
  return {
    id: order.id,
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

async function locations(
  tx: Transaction<DatabaseTables>,
  customerId: string,
  input: ReturnType<typeof normalizeCreation>,
) {
  const restaurant = await tx
    .selectFrom('restaurant_profiles as profile')
    .innerJoin('actors as actor', 'actor.id', 'profile.actor_id')
    .select('profile.pickup_location')
    .where('profile.actor_id', '=', input.restaurant_id)
    .where('actor.active', '=', true)
    .executeTakeFirst();
  if (!restaurant) throw new OrderError('RESTAURANT_NOT_FOUND');

  const customer = await tx
    .selectFrom('customer_profiles')
    .select('default_delivery_location')
    .where('actor_id', '=', customerId)
    .executeTakeFirst();
  if (!customer)
    throw new OrderError('VALIDATION_ERROR', 'A customer profile is required.');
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
  // Assignment verification is unavailable in Phase 2. Deny independently of existence.
  if (actor.role === 'RIDER') throw new OrderError('ASSIGNMENT_REQUIRED');
  const order = await byId(db, id).executeTakeFirst();
  if (!order) throw new OrderError('ORDER_NOT_FOUND');
  requireOrderAccess(order, actor);
  return orderResponse(order, await orderItems(db, id));
}

export function transitionOrder(
  db: Database,
  id: string,
  actor: Actor,
  status: OrderStatus,
  reason?: string,
) {
  if (actor.role === 'RIDER') throw new OrderError('ASSIGNMENT_REQUIRED');
  return db
    .transaction()
    .setIsolationLevel('read committed')
    .execute(async (tx) => {
      // Payment and dispatch writers acquire this order lock before related rows.
      const order = await byId(tx, id).forUpdate().executeTakeFirst();
      if (!order) throw new OrderError('ORDER_NOT_FOUND');
      const change = planTransition(order, actor, status, reason);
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
        await tx
          .updateTable('dispatch_requests')
          .set({ invalidated_at: updated.updated_at })
          .where('order_id', '=', id)
          .where('invalidated_at', 'is', null)
          .returning('order_id')
          .executeTakeFirstOrThrow();
        await cancelOffers(tx, id);
      }
      return orderResponse(updated, await orderItems(tx, id));
    });
}
