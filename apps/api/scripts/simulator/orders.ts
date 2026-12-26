import { sign } from '../../test/support/payment.ts';
import { readyAt, type OrderSpec } from './scenario.ts';
import type { Actor, OrderRecord, World } from './world.ts';

interface Cast {
  run: string;
  customers: Actor[];
  restaurants: Actor[];
  admin: Actor;
  webhookSecret: string;
}

export function paymentEvent(run: string, spec: OrderSpec, orderId: string) {
  return Buffer.from(
    JSON.stringify({
      id: `evt_${run}_${spec.alias}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: spec.total },
    }),
  );
}

/** Customer checkout and payment, then the restaurant's part of the order. */
export async function processOrder(world: World, cast: Cast, spec: OrderSpec) {
  const { client, clock, metrics, config, tracker } = world;
  const customer = cast.customers[spec.customer]!;
  const restaurant = cast.restaurants[spec.restaurant]!;
  metrics.count('orders.attempted');

  const create = (intentional: boolean) =>
    client.post<{ id: string; total: number; status: string }>(
      'order.create',
      '/api/orders',
      {
        token: customer.token,
        headers: { 'idempotency-key': `${cast.run}-${spec.alias}` },
        json: {
          restaurant_id: restaurant.id,
          items: spec.items,
          total: spec.total,
          delivery_location: spec.delivery,
        },
        intentional,
      },
    );
  // A replayed checkout races its own duplicate, like an impatient client.
  const [reply, duplicate] = await Promise.all([
    create(false),
    spec.replay ? create(true) : undefined,
  ]);
  const { id, total } = reply.body;
  if (total !== spec.total) throw new Error('Unexpected order total');
  if (duplicate) {
    if (duplicate.body.id !== id)
      throw new Error('A retry created a new order');
    metrics.count('replays.checkout');
  }
  const record: OrderRecord = {
    spec,
    id,
    customer,
    restaurant,
    pickup: world.scenario.restaurants[spec.restaurant]!.pickup,
    submittedAt: reply.startedAt,
    at: {},
  };
  // Arrivals follow the schedule, never the completion of earlier orders.
  metrics.observe(
    'demand.lag',
    reply.startedAt - (world.begunAt + spec.arrivalMs),
  );
  world.orders.set(id, record);
  world.advance(record, 'created', reply.finishedAt);
  await tracker?.follow(id, customer.token);

  await pay(world, cast, record);
  if (spec.cancel === 'customer') return cancel(world, record, customer.token);

  await expectOwned(world, record, restaurant.token, 'PLACED');
  const accepted = await world.transition(record, restaurant.token, 'ACCEPTED');
  world.advance(record, 'accepted', accepted.finishedAt);
  if (spec.cancel === 'restaurant')
    return cancel(world, record, restaurant.token);

  await clock.until(
    readyAt(config, accepted.finishedAt, spec.preparationSeconds),
  );
  const ready = await world.transition(record, restaurant.token, 'READY');
  world.advance(record, 'ready', ready.finishedAt);
  if (spec.cancel === 'admin') return cancel(world, record, cast.admin.token);
  await expectOwned(world, record, customer.token);
}

async function pay(world: World, cast: Cast, record: OrderRecord) {
  const { client, metrics } = world;
  const raw = paymentEvent(cast.run, record.spec, record.id);
  const send = (intentional: boolean) =>
    client.post<{ payment_status: string }>(
      'payment.webhook',
      '/api/payments/webhook',
      {
        raw,
        headers: {
          'x-signature': sign(raw, undefined, cast.webhookSecret),
        },
        intentional,
        ...(intentional ? { expected: ['PAYMENT_EVENT_REPLAYED'] } : {}),
        settled: ['PAYMENT_EVENT_REPLAYED'],
      },
    );
  const reply = await send(false);
  world.advance(record, 'paid', reply.finishedAt);
  if (!record.spec.replay) return;
  if ((await send(true)).code !== 'PAYMENT_EVENT_REPLAYED')
    throw new Error('A duplicate payment was not recognized');
  metrics.count('replays.payment');
}

async function expectOwned(
  world: World,
  record: OrderRecord,
  token: string,
  status?: string,
) {
  const { body } = await world.client.get<{
    id: string;
    status: string;
    payment_status: string;
  }>('order.read', '/api/orders/' + record.id, { token });
  if (
    body.id !== record.id ||
    body.payment_status !== 'SUCCEEDED' ||
    (status && body.status !== status)
  )
    throw new Error('The order read does not match confirmed state');
}

async function cancel(world: World, record: OrderRecord, token: string) {
  const reply = await world.transition(record, token, 'CANCELLED', [
    // A rider may collect the food before an administrator reacts.
    'INVALID_ORDER_TRANSITION',
    'ORDER_ALREADY_TERMINAL',
  ]);
  if (reply.outcome !== 'ok' && reply.attempts === 1) {
    world.metrics.count('cancellations.too_late');
    return;
  }
  if (reply.outcome === 'ok' && !reply.body.refund_required)
    throw new Error('A paid cancellation did not request a refund review');
  world.advance(record, 'cancelled', reply.finishedAt);
}

/** One loop launches arrivals in order. Each order is tracked until it ends. */
export async function admit(
  world: World,
  start: number,
  launch: (spec: OrderSpec) => Promise<void>,
) {
  const active = new Set<Promise<void>>();
  const arrivals = [...world.scenario.orders].sort(
    (a, b) => a.arrivalMs - b.arrivalMs,
  );
  try {
    for (const spec of arrivals) {
      await world.clock.until(start + spec.arrivalMs);
      const task = launch(spec);
      active.add(task);
      void task.finally(() => active.delete(task)).catch(() => {});
    }
  } finally {
    await Promise.allSettled(active);
  }
}
