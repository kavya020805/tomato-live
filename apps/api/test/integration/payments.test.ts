import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDatabase } from '../../src/db/database.ts';
import { createMigrator, migrateToLatest } from '../../src/db/migrations.ts';
import { createLogger } from '../../src/logger.ts';
import { testEnv } from '../support/config.ts';
import { sign } from '../support/payment.ts';
import { postgisImage } from './postgis-image.ts';

type Actor = { id: string; token: string };
const total = 29800;
let container: StartedPostgreSqlContainer;
let db: ReturnType<typeof openDatabase>;
let customer: Actor, restaurant: Actor;
let upgradedOrder: string;
const logs: string[] = [];
const logger = createLogger('info', { write: (line) => logs.push(line) });
function instance(index: number) {
  const url = new URL(container.getConnectionUri());
  url.searchParams.set('application_name', 'payment-api-' + index);
  return createApp(
    loadConfig({
      ...testEnv,
      DATABASE_URL: url.toString(),
      ENABLE_EVAL_ENDPOINTS: 'true',
    }),
    { logger },
  );
}
const apps: ReturnType<typeof createApp>[] = [];
beforeAll(async () => {
  container = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  db = openDatabase(container.getConnectionUri(), logger, 10000);
  const phase2 = await createMigrator(db).migrateTo('0003_orders');
  expect(phase2.error).toBeUndefined();
  apps.push(instance(0), instance(1));
  const actors = await apps[0]!.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: {
      customers: 1,
      restaurants: 1,
      riders: 1,
      rider_capacity: 2,
      near: { lat: 23.02, lng: 72.57 },
    },
  });
  expect(actors.statusCode).toBe(200);
  const fixture = actors.json<{
    customers: [Actor];
    restaurants: [Actor];
    riders: Actor[];
  }>();
  customer = fixture.customers[0];
  restaurant = fixture.restaurants[0];
  expect(fixture.riders).toHaveLength(1);
  // Written directly, because this revision of the API needs the final schema.
  upgradedOrder = randomUUID();
  await sql`INSERT INTO orders (id,customer_id,restaurant_id,total,pickup_location,delivery_location)
    SELECT ${upgradedOrder}::uuid,c.actor_id,r.actor_id,${total}::int,r.pickup_location,c.default_delivery_location
    FROM customer_profiles c CROSS JOIN restaurant_profiles r`.execute(db);
  await sql`INSERT INTO order_events (order_id,sequence,status,actor_id,occurred_at)
    SELECT id,1,status,customer_id,created_at FROM orders`.execute(db);
  const upgrade = await migrateToLatest(db);
  expect(upgrade.results).toEqual([
    { migrationName: '0004_payments', direction: 'Up', status: 'Success' },
    {
      migrationName: '0005_rider_locations',
      direction: 'Up',
      status: 'Success',
    },
    { migrationName: '0006_dispatch', direction: 'Up', status: 'Success' },
    { migrationName: '0007_assignments', direction: 'Up', status: 'Success' },
    { migrationName: '0008_tracking', direction: 'Up', status: 'Success' },
    { migrationName: '0009_eta', direction: 'Up', status: 'Success' },
    { migrationName: '0010_batching', direction: 'Up', status: 'Success' },
    {
      migrationName: '0011_route_tracking',
      direction: 'Up',
      status: 'Success',
    },
    { migrationName: '0012_rate_limits', direction: 'Up', status: 'Success' },
    { migrationName: '0013_demo_sessions', direction: 'Up', status: 'Success' },
    {
      migrationName: '0014_ai_reservations',
      direction: 'Up',
      status: 'Success',
    },
  ]);
  expect(upgrade.error).toBeUndefined();
  expect(await migrateToLatest(db)).toEqual({ results: [] });
  await apps[1]!.ready();
});
afterAll(async () => {
  try {
    await Promise.all([...apps.map((app) => app.close()), db?.destroy()]);
  } finally {
    await container?.stop();
  }
});
function bearer(actor: Actor) {
  return { authorization: 'Bearer ' + actor.token };
}
async function place() {
  const response = await apps[0]!.inject({
    method: 'POST',
    url: '/api/orders',
    headers: { ...bearer(customer), 'idempotency-key': randomUUID() },
    payload: { restaurant_id: restaurant.id, total },
  });
  expect(response.statusCode).toBe(201);
  return response.json<{ id: string }>().id;
}
function status(id: string, target: 'ACCEPTED' | 'CANCELLED' | 'READY') {
  return apps[1]!.inject({
    method: 'POST',
    url: '/api/orders/' + id + '/status',
    headers: bearer(target === 'CANCELLED' ? customer : restaurant),
    payload: { status: target },
  });
}
function event(order_id: string, id: string = randomUUID(), amount = total) {
  return Buffer.from(
    JSON.stringify({
      id,
      type: 'payment.succeeded',
      data: { order_id, amount },
    }),
  );
}
function deliver(payload: Buffer, index = 0, signature = sign(payload)) {
  return apps[index]!.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    payload,
    headers: {
      'content-type': 'application/json; charset=UTF-8',
      'x-signature': signature,
    },
  });
}
const state = (id: string) =>
  db
    .selectFrom('orders')
    .select([
      'payment_status',
      'status',
      'version',
      'refund_required',
      'updated_at',
    ])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
const evidence = (id: string) =>
  db
    .selectFrom('payment_events')
    .selectAll()
    .where('order_id', '=', id)
    .execute();
function error(
  response: { statusCode: number; json(): unknown },
  code: string,
  http = 409,
) {
  expect(response.statusCode).toBe(http);
  expect(response.json()).toMatchObject({
    error: { code, request_id: expect.any(String) },
  });
}

it('settles an existing Phase 2 order via the public path, survives restart and preserves READY', async () => {
  const id = upgradedOrder;
  error(await status(id, 'ACCEPTED'), 'PAYMENT_REQUIRED');
  const original = event(id, 'evt_🍅');
  const result = await deliver(
    original,
    0,
    sign(original, Math.floor(Date.now() / 1000) - 30),
  );
  expect(result.statusCode).toBe(200);
  expect(result.json()).toEqual({ payment_status: 'SUCCEEDED' });
  const read = await apps[1]!.inject({
    url: '/api/orders/' + id,
    headers: bearer(customer),
  });
  expect(read.json()).toMatchObject({
    payment_status: 'SUCCEEDED',
    status: 'PLACED',
    refund_required: false,
  });
  expect((await state(id)).version).toBe(1);
  expect((await status(id, 'ACCEPTED')).statusCode).toBe(200);
  expect((await status(id, 'READY')).statusCode).toBe(200);
  await apps[0]!.close();
  apps[0] = instance(0);
  error(await deliver(original), 'PAYMENT_EVENT_REPLAYED');
  const equivalent = Buffer.from(
    JSON.stringify(
      {
        data: { amount: total, order_id: id.toUpperCase() },
        type: 'payment.succeeded',
        id: 'evt_🍅',
      },
      null,
      2,
    ),
  );
  error(await deliver(equivalent), 'PAYMENT_EVENT_REPLAYED');
  error(await deliver(event(id, 'evt_🍅', 1)), 'PAYMENT_EVENT_CONFLICT');
  error(await deliver(event(id)), 'ORDER_ALREADY_PAID');
  expect(await evidence(id)).toMatchObject([
    {
      event_id: 'evt_🍅',
      amount: total,
      after_cancellation: false,
      processed_at: expect.any(Date),
    },
  ]);
  expect(
    await db
      .selectFrom('dispatch_requests')
      .selectAll()
      .where('order_id', '=', id)
      .execute(),
  ).toMatchObject([{ invalidated_at: null, ready_sequence: 3 }]);
  expect(
    await db
      .selectFrom('order_events')
      .select('status')
      .where('order_id', '=', id)
      .orderBy('sequence')
      .execute(),
  ).toEqual([
    { status: 'PLACED' },
    { status: 'ACCEPTED' },
    { status: 'READY' },
  ]);
});

it('does not reserve IDs for unknown orders, invalid signatures or wrong amounts', async () => {
  const id = await place(),
    key = randomUUID(),
    body = event(id, key);
  error(await deliver(event(randomUUID(), key)), 'ORDER_NOT_FOUND', 404);
  error(await deliver(event(id, key, 1)), 'PAYMENT_AMOUNT_MISMATCH');
  error(
    await deliver(body, 0, sign(event(id))),
    'INVALID_PAYMENT_SIGNATURE',
    401,
  );
  expect(await evidence(id)).toEqual([]);
  expect((await state(id)).payment_status).toBe('PENDING');
  expect((await deliver(body)).statusCode).toBe(200);
});

it.each(['payment_events', 'orders'] as const)(
  'rolls back a failed %s write, protects errors and permits retry',
  async (table) => {
    const id = await place(),
      body = event(id),
      signature = sign(body);
    const initial = await state(id);
    const target = sql.table(table);
    await sql`ALTER TABLE ${target} ADD CONSTRAINT injected_failure CHECK (false) NOT VALID`.execute(
      db,
    );
    try {
      const result = await deliver(body, 0, signature);
      error(result, 'INTERNAL_ERROR', 500);
      const output = logs.join('') + result.body;
      for (const secret of [
        testEnv.PAYMENT_WEBHOOK_SECRET,
        signature,
        signature.split('v1=')[1]!,
        body.toString(),
        customer.token,
        restaurant.token,
        container.getConnectionUri(),
        'injected_failure',
        'stack',
      ])
        expect(output.includes(secret)).toBe(false);
      expect(await evidence(id)).toEqual([]);
      expect(await state(id)).toEqual(initial);
    } finally {
      await sql`ALTER TABLE ${target} DROP CONSTRAINT injected_failure`.execute(
        db,
      );
    }
    expect((await deliver(body, 1)).statusCode).toBe(200);
    expect(await evidence(id)).toHaveLength(1);
  },
);

it.each([true, false])(
  'retains settlement and one refund flag (cancel first = %s)',
  async (first) => {
    const id = await place(),
      body = event(id);
    if (first) expect((await status(id, 'CANCELLED')).statusCode).toBe(200);
    expect((await deliver(body)).statusCode).toBe(200);
    if (!first) expect((await status(id, 'CANCELLED')).statusCode).toBe(200);
    const cancelled = await state(id);
    expect(cancelled).toMatchObject({
      status: 'CANCELLED',
      version: 2,
      refund_required: true,
      payment_status: 'SUCCEEDED',
    });
    error(await deliver(body), 'PAYMENT_EVENT_REPLAYED');
    error(await deliver(event(id)), 'ORDER_ALREADY_PAID');
    expect(await state(id)).toEqual(cancelled);
    expect(await evidence(id)).toMatchObject([{ after_cancellation: first }]);
  },
);

// Hold the target rows until both independent API pools are waiting in PostgreSQL.
async function race<T>(ids: string[], start: () => Promise<T>) {
  const { pending } = await db.transaction().execute(async (tx) => {
    await tx
      .selectFrom('orders')
      .select('id')
      .where('id', 'in', ids)
      .forUpdate()
      .execute();
    const pending = start();
    const deadline = performance.now() + 1500;
    do {
      const result = await sql<{
        pools: number;
      }>`SELECT count(DISTINCT application_name)::int AS pools FROM pg_stat_activity
 WHERE application_name IN ('payment-api-0','payment-api-1') AND wait_event_type='Lock' AND query LIKE '%from "orders"%for update%'`.execute(
        tx,
      );
      if (result.rows[0]?.pools === 2) return { pending };
      await sql`SELECT pg_stat_clear_snapshot()`.execute(tx);
      await setImmediate();
    } while (performance.now() < deadline);
    throw new Error('Expected both pools to reach the order lock');
  });
  return pending;
}

it.each(['ACCEPTED', 'CANCELLED'] as const)(
  'serializes payment with %s',
  async (target) => {
    const id = await place();
    const [payment, transition] = await race([id], () =>
      Promise.all([deliver(event(id)), status(id, target)]),
    );
    expect(payment.statusCode).toBe(200);
    const accepted = target === 'ACCEPTED' && transition.statusCode === 200;
    if (target === 'ACCEPTED' && !accepted)
      error(transition, 'PAYMENT_REQUIRED');
    else expect(transition.statusCode).toBe(200);
    const changed = transition.statusCode === 200;
    expect(await state(id)).toMatchObject({
      payment_status: 'SUCCEEDED',
      status: changed ? target : 'PLACED',
      version: changed ? 2 : 1,
      refund_required: target === 'CANCELLED',
    });
    expect(await evidence(id)).toHaveLength(1);
    process.stdout.write(
      'Payment vs ' + target + ' HTTP ' + transition.statusCode + '\n',
    );
  },
);

it('allows one of many distinct payment IDs per order', async () => {
  const id = await place();
  const results = await race([id], () =>
    Promise.all(
      Array.from({ length: 20 }, (_, i) => deliver(event(id), i % 2)),
    ),
  );
  expect(results.filter((r) => r.statusCode === 200)).toHaveLength(1);
  for (const result of results)
    if (result.statusCode !== 200) error(result, 'ORDER_ALREADY_PAID');
  expect(await evidence(id)).toHaveLength(1);
  expect((await state(id)).payment_status).toBe('SUCCEEDED');
});

it('reserves one shared event across different locked orders', async () => {
  const ids = await Promise.all([place(), place()]);
  const key = randomUUID();
  const results = await race(ids, () =>
    Promise.all(ids.map((id, i) => deliver(event(id, key), i))),
  );
  expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  for (const [i, result] of results.entries()) {
    const won = result.statusCode === 200;
    if (!won) error(result, 'PAYMENT_EVENT_CONFLICT');
    expect((await state(ids[i]!)).payment_status).toBe(
      won ? 'SUCCEEDED' : 'PENDING',
    );
    expect(await evidence(ids[i]!)).toHaveLength(won ? 1 : 0);
  }
});

it.each([true, false])(
  'measures 100 simultaneous payments (shared event = %s)',
  async (shared) => {
    const ids = await Promise.all(
      Array.from({ length: shared ? 1 : 100 }, () => place()),
    );
    const requests = ids.map((id) => {
      const body = event(id);
      return { body, signature: sign(body) };
    });
    const start = performance.now();
    const results = await Promise.all(
      Array.from({ length: 100 }, async (_, i) => {
        const { body, signature } = requests[i % ids.length]!;
        const sent = performance.now();
        const response = await deliver(body, i % 2, signature);
        return { response, ms: performance.now() - sent };
      }),
    );
    const wall = performance.now() - start;
    const successes = results.filter(
      (r) => r.response.statusCode === 200,
    ).length;
    expect(successes).toBe(ids.length);
    for (const { response } of results)
      if (response.statusCode !== 200)
        error(response, 'PAYMENT_EVENT_REPLAYED');
    const settled = await db
      .selectFrom('payment_events')
      .innerJoin('orders', 'orders.id', 'payment_events.order_id')
      .select([
        'orders.id',
        'orders.payment_status',
        'orders.status',
        'orders.version',
      ])
      .where('orders.id', 'in', ids)
      .execute();
    expect(settled).toHaveLength(ids.length);
    expect(new Set(settled.map((row) => row.id))).toEqual(new Set(ids));
    for (const row of settled)
      expect(row).toMatchObject({
        payment_status: 'SUCCEEDED',
        status: 'PLACED',
        version: 1,
      });
    const sorted = results.map((r) => r.ms).sort((a, b) => a - b);
    process.stdout.write(
      'Payment smoke ' +
        JSON.stringify({
          shared,
          attempted: 100,
          successes,
          replayed: 100 - successes,
          unexpected: 0,
          committed: settled.length,
          state: 'SUCCEEDED',
          wall: wall.toFixed(2),
          percentiles: [49, 94, 98].map((i) => sorted[i]!.toFixed(2)),
        }) +
        '\n',
    );
  },
);
