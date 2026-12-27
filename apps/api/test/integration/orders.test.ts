import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql, type RawBuilder } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDatabase } from '../../src/db/database.ts';
import { createMigrator, migrateToLatest } from '../../src/db/migrations.ts';
import { geography } from '../../src/identity/actors.ts';
import { issueToken } from '../../src/identity/auth.ts';
import { createLogger } from '../../src/logger.ts';
import type { OrderStatus } from '../../src/orders/model.ts';
import type { OrderResponse } from '../../src/orders/schemas.ts';
import { testEnv } from '../support/config.ts';
import { postgisImage } from './postgis-image.ts';

interface TestActor {
  id: string;
  token: string;
}

const pickup = { lat: 23.0225, lng: 72.5714 };
const delivery = { lat: 23.025, lng: 72.578 };
const items = [{ name: 'Margherita Pizza', quantity: 2, unit_price: 14900 }];
const total = 29800;
const expectError = (code: string) => ({
  error: { code, request_id: expect.any(String) },
});
const appNames = ['phase2-api-a', 'phase2-api-b'];
const bearer = (actor: TestActor) => ({
  authorization: 'Bearer ' + actor.token,
});

describe('orders on real PostgreSQL and PostGIS', () => {
  let container: StartedPostgreSqlContainer | undefined;
  let db: ReturnType<typeof openDatabase>;
  let apps: ReturnType<typeof createApp>[] = [];
  let customer: TestActor, customerTwo: TestActor, inactive: TestActor;
  let restaurant: TestActor,
    restaurantTwo: TestActor,
    inactiveRestaurant: TestActor;
  let rider: TestActor, admin: TestActor;

  beforeAll(async () => {
    container = await new PostgreSqlContainer(postgisImage)
      .withPlatform('linux/amd64')
      .start();
    const url = container.getConnectionUri();
    db = openDatabase(url, createLogger('silent'), 10_000);
    const phaseOne = await createMigrator(db).migrateTo('0002_identity');
    expect(phaseOne.error).toBeUndefined();
    expect(phaseOne.results?.map((result) => result.migrationName)).toEqual([
      '0001_postgis',
      '0002_identity',
    ]);
    apps = appNames.map((name) => {
      const tagged = new URL(url);
      tagged.searchParams.set('application_name', name);
      return createApp(
        loadConfig({
          ...testEnv,
          DATABASE_URL: tagged.toString(),
          LOG_LEVEL: 'silent',
          ENABLE_EVAL_ENDPOINTS: 'true',
        }),
      );
    });
    const fixture = await apps[0]!.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        customers: 3,
        restaurants: 3,
        riders: 1,
        near: pickup,
        rider_capacity: 2,
      },
    });
    expect(fixture.statusCode).toBe(200);
    const provisioned = fixture.json<{
      customers: TestActor[];
      restaurants: TestActor[];
      riders: TestActor[];
    }>();
    [customer, customerTwo, inactive] = provisioned.customers as [
      TestActor,
      TestActor,
      TestActor,
    ];
    [restaurant, restaurantTwo, inactiveRestaurant] =
      provisioned.restaurants as [TestActor, TestActor, TestActor];
    rider = provisioned.riders[0]!;
    const id = randomUUID();
    await db
      .insertInto('actors')
      .values({ id, role: 'ADMIN', eval_batch_id: null })
      .execute();
    admin = { id, token: issueToken(apps[0]!.jwt, { id, role: 'ADMIN' }) };

    const upgraded = await migrateToLatest(db);
    expect(upgraded.error).toBeUndefined();
    expect(upgraded.results).toEqual([
      { migrationName: '0003_orders', direction: 'Up', status: 'Success' },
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
      {
        migrationName: '0013_demo_sessions',
        direction: 'Up',
        status: 'Success',
      },
      {
        migrationName: '0014_ai_reservations',
        direction: 'Up',
        status: 'Success',
      },
    ]);
    expect(await migrateToLatest(db)).toEqual({ results: [] });
    await db
      .updateTable('actors')
      .set({ active: false })
      .where('id', 'in', [inactive.id, inactiveRestaurant.id])
      .execute();
    await db
      .updateTable('restaurant_profiles')
      .set({ pickup_location: geography(pickup) })
      .where('actor_id', '=', restaurant.id)
      .execute();
    await db
      .updateTable('customer_profiles')
      .set({ default_delivery_location: geography(delivery) })
      .where('actor_id', 'in', [customer.id, customerTwo.id])
      .execute();
    expect(
      (
        await apps[1]!.inject({
          url: '/api/auth/me',
          headers: bearer(customer),
        })
      ).json(),
    ).toMatchObject({ id: customer.id, role: 'CUSTOMER' });
  });

  afterAll(async () => {
    try {
      await Promise.all([...apps.map((app) => app.close()), db?.destroy()]);
    } finally {
      await container?.stop();
    }
  });

  const canonical = () => ({ restaurant_id: restaurant.id, items });
  function create(
    key: string | string[] | undefined,
    payload: Record<string, unknown> = canonical(),
    actor: TestActor | null = customer,
    appIndex = 0,
  ) {
    return apps[appIndex]!.inject({
      method: 'POST',
      url: '/api/orders',
      headers: {
        ...(actor && bearer(actor)),
        ...(key !== undefined && { 'idempotency-key': key }),
      },
      payload,
    });
  }

  function read(id: string, actor?: TestActor, query = '') {
    return apps[0]!.inject({
      url: '/api/orders/' + id + query,
      ...(actor && { headers: bearer(actor) }),
    });
  }

  function status(
    id: string,
    target: OrderStatus,
    actor: TestActor,
    reason?: string,
    appIndex = 0,
  ) {
    return apps[appIndex]!.inject({
      method: 'POST',
      url: '/api/orders/' + id + '/status',
      headers: bearer(actor),
      payload: { status: target, ...(reason !== undefined && { reason }) },
    });
  }

  async function placed(key: string, paid = false) {
    const response = await create(key);
    expect(response.statusCode).toBe(201);
    const order = response.json<OrderResponse>();
    if (paid) {
      await db
        .updateTable('orders')
        .set({ payment_status: 'SUCCEEDED' })
        .where('id', '=', order.id)
        .execute();
    }
    return order;
  }

  function history(id: string) {
    return db
      .selectFrom('order_events')
      .selectAll()
      .where('order_id', '=', id)
      .orderBy('sequence')
      .execute();
  }

  function handoff(id: string) {
    return db
      .selectFrom('dispatch_requests')
      .selectAll()
      .where('order_id', '=', id)
      .execute();
  }

  async function counts() {
    const result = await sql<{ orders: number; events: number; items: number }>`
      SELECT (SELECT count(*)::integer FROM orders) AS orders,
        (SELECT count(*)::integer FROM order_events) AS events,
        (SELECT count(*)::integer FROM order_items) AS items
    `.execute(db);
    return result.rows[0]!;
  }

  it('upgrades live Phase 1 profiles and creates an itemized order with independent state and history', async () => {
    const order = await placed('itemized');
    expect(order).toEqual({
      id: expect.any(String),
      status: 'PLACED',
      payment_status: 'PENDING',
      total,
      restaurant_id: restaurant.id,
      currency: 'INR',
      items,
      created_at: expect.stringMatching(/Z$/),
      updated_at: expect.stringMatching(/Z$/),
      refund_required: false,
    });
    expect(order.created_at).toBe(order.updated_at);
    expect(await history(order.id)).toEqual([
      {
        order_id: order.id,
        sequence: 1,
        previous_status: null,
        status: 'PLACED',
        actor_id: customer.id,
        occurred_at: new Date(order.created_at),
        reason: null,
      },
    ]);
    const snapshots = await sql<{
      pickup_lat: number;
      pickup_lng: number;
      delivery_lat: number;
      delivery_lng: number;
    }>`
      SELECT ST_Y(pickup_location::geometry) AS pickup_lat, ST_X(pickup_location::geometry) AS pickup_lng,
        ST_Y(delivery_location::geometry) AS delivery_lat, ST_X(delivery_location::geometry) AS delivery_lng
      FROM orders WHERE id = ${order.id}
    `.execute(db);
    expect(snapshots.rows).toEqual([
      {
        pickup_lat: pickup.lat,
        pickup_lng: pickup.lng,
        delivery_lat: delivery.lat,
        delivery_lng: delivery.lng,
      },
    ]);
    const persisted = await db
      .selectFrom('orders')
      .selectAll()
      .where('id', '=', order.id)
      .executeTakeFirstOrThrow();
    await expect(
      db
        .insertInto('orders')
        .values({ ...persisted, id: randomUUID(), customer_id: rider.id })
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      db
        .insertInto('orders')
        .values({ ...persisted, id: randomUUID(), restaurant_id: customer.id })
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('accepts total-only orders, matching totals and explicit location, and rejects missing defaults', async () => {
    await db
      .updateTable('customer_profiles')
      .set({ default_delivery_location: null })
      .where('actor_id', '=', customerTwo.id)
      .execute();
    try {
      const payload = { restaurant_id: restaurant.id, total };
      const missing = await create('no-default', payload, customerTwo);
      expect(missing.statusCode).toBe(400);
      expect(missing.json()).toMatchObject({
        error: { message: expect.stringContaining('delivery location') },
      });
      const response = await create(
        'no-default',
        { ...payload, delivery_location: pickup },
        customerTwo,
      );
      expect(response.statusCode).toBe(201);
      const order = response.json<OrderResponse>();
      expect(order.items).toEqual([]);
      const snapshots = await sql<{ equal: boolean }>`
        SELECT ST_Equals(delivery_location::geometry, (${geography(pickup)})::geometry) AS equal
        FROM orders WHERE id = ${order.id}
      `.execute(db);
      expect(snapshots.rows).toEqual([{ equal: true }]);
      expect(
        await db
          .selectFrom('order_items')
          .selectAll()
          .where('order_id', '=', order.id)
          .execute(),
      ).toEqual([]);
      expect(
        (await create('matching-total', { ...canonical(), total })).statusCode,
      ).toBe(201);
    } finally {
      await db
        .updateTable('customer_profiles')
        .set({ default_delivery_location: geography(delivery) })
        .where('actor_id', '=', customerTwo.id)
        .execute();
    }
  });

  it.each([
    ['total mismatch', { items, total: 1 }],
    ['empty items', { items: [], total }],
    ['empty order', {}],
    ['zero quantity', { items: [{ ...items[0], quantity: 0 }] }],
    ['fractional quantity', { items: [{ ...items[0], quantity: 1.5 }] }],
    ['string quantity', { items: [{ ...items[0], quantity: '2' }] }],
    ['negative price', { items: [{ ...items[0], unit_price: -1 }] }],
    [
      'unsafe multiplication input',
      { items: [{ ...items[0], quantity: Number.MAX_SAFE_INTEGER + 1 }] },
    ],
    [
      'derived total overflow',
      { items: [{ ...items[0], quantity: 100, unit_price: 1_000_000 }] },
    ],
    ['blank item name', { items: [{ ...items[0], name: ' ' }] }],
    ['negative total', { total: -1 }],
    ['zero total', { total: 0 }],
    ['string total', { total: '29800' }],
    ['unsafe integer', { total: Number.MAX_SAFE_INTEGER + 1 }],
    ['latitude', { total, delivery_location: { lat: 91, lng: 0 } }],
    ['longitude', { total, delivery_location: { lat: 0, lng: -181 } }],
    [
      'nested extra field',
      { total, delivery_location: { ...pickup, zoom: 12 } },
    ],
    ['spoofed identity', { total, customer_id: randomUUID() }],
    ['spoofed status', { total, status: 'READY' }],
    ['spoofed payment', { total, payment_status: 'SUCCEEDED' }],
    ['spoofed assignment', { total, assigned_rider_id: randomUUID() }],
    ['caller pickup', { total, pickup_location: pickup }],
    ['internal version', { total, version: 1 }],
    ['timestamp', { total, created_at: '2026-01-01T00:00:00Z' }],
    ['invalid restaurant UUID', { total, restaurant_id: 'invalid' }],
  ] as const)('rejects invalid creation input (%s)', async (_label, fields) => {
    const response = await create('invalid-input', {
      restaurant_id: restaurant.id,
      ...fields,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject(expectError('VALIDATION_ERROR'));
  });

  it('bounds payloads before persistence', async () => {
    const response = await create('oversize', {
      ...canonical(),
      oversized: 'x'.repeat(33000),
    });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject(expectError('PAYLOAD_TOO_LARGE'));
  });

  it.each(
    [
      undefined,
      '',
      '  ',
      'sp ace',
      'comma,join',
      'x'.repeat(129),
      ['same', 'same'],
    ].map((key) => ({ key })),
  )('requires one bounded ASCII idempotency key ($key)', async ({ key }) => {
    const response = await create(key);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject(expectError('VALIDATION_ERROR'));
  });

  it('requires authenticated customers and an active restaurant', async () => {
    expect((await create('anonymous', canonical(), null)).statusCode).toBe(401);
    expect(
      (await create('wrong-role', canonical(), restaurant)).statusCode,
    ).toBe(403);
    for (const id of [randomUUID(), inactiveRestaurant.id, customer.id]) {
      const response = await create('missing-restaurant', {
        restaurant_id: id,
        total,
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject(
        expectError('RESTAURANT_NOT_FOUND'),
      );
    }
    expect((await create('missing-restaurant')).statusCode).toBe(201);
  });

  it('exposes only authorized current state and conceals foreign order IDs', async () => {
    const order = await placed('ownership');
    const owned = await read(order.id, customer);
    expect(owned.statusCode).toBe(200);
    expect(owned.json()).toEqual({
      ...order,
      eta: {
        stage: 'AWAITING_PAYMENT',
        method: 'UNAVAILABLE',
        reason: 'PAYMENT_REQUIRED',
        confidence: null,
        remaining_seconds: null,
        lower_seconds: null,
        upper_seconds: null,
        estimated_arrival_at: null,
        updated_at: expect.any(String),
      },
    });
    for (const actor of [restaurant, admin]) {
      const response = await read(order.id, actor);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(order);
    }
    for (const actor of [customerTwo, restaurantTwo]) {
      expect((await read(order.id, actor)).json()).toMatchObject(
        expectError('ORDER_NOT_FOUND'),
      );
      expect((await status(order.id, 'PLACED', actor)).statusCode).toBe(404);
    }
    for (const id of [order.id, randomUUID()]) {
      expect((await read(id, rider)).json()).toMatchObject(
        expectError('ASSIGNMENT_REQUIRED'),
      );
      expect((await status(id, 'PICKED_UP', rider)).statusCode).toBe(403);
    }
    expect(
      (await read(order.id, rider, '?rider_id=' + rider.id)).statusCode,
    ).toBe(400);
    expect((await read(order.id, inactive)).statusCode).toBe(401);
    expect((await read(order.id)).statusCode).toBe(401);
    expect((await read('invalid', admin)).statusCode).toBe(400);
    expect((await read(randomUUID(), admin)).statusCode).toBe(404);
  });

  it('normalizes equivalent requests and replays original state after profiles and status change', async () => {
    const order = await placed('normalize', true);
    expect((await status(order.id, 'ACCEPTED', restaurant)).statusCode).toBe(
      200,
    );
    const changed = { lat: 24, lng: 73 };
    await db
      .updateTable('restaurant_profiles')
      .set({ pickup_location: geography(changed) })
      .where('actor_id', '=', restaurant.id)
      .execute();
    await db
      .updateTable('customer_profiles')
      .set({ default_delivery_location: null })
      .where('actor_id', '=', customer.id)
      .execute();
    try {
      const replay = await create(
        'normalize',
        {
          total,
          items: [
            { unit_price: 14900, quantity: 2, name: '  Margherita Pizza  ' },
          ],
          restaurant_id: restaurant.id.toUpperCase(),
        },
        customer,
        1,
      );
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toEqual(order);
      expect((await read(order.id, customer)).json()).toMatchObject({
        status: 'ACCEPTED',
        payment_status: 'SUCCEEDED',
      });
      const conflict = await create('normalize', {
        ...canonical(),
        delivery_location: delivery,
      });
      expect(conflict.statusCode).toBe(409);
      expect(conflict.json()).toMatchObject(
        expectError('IDEMPOTENCY_CONFLICT'),
      );
      expect(
        (await create('normalize', { restaurant_id: restaurant.id, total }))
          .statusCode,
      ).toBe(409);
      expect(await history(order.id)).toHaveLength(2);
    } finally {
      await db
        .updateTable('restaurant_profiles')
        .set({ pickup_location: geography(pickup) })
        .where('actor_id', '=', restaurant.id)
        .execute();
      await db
        .updateTable('customer_profiles')
        .set({ default_delivery_location: geography(delivery) })
        .where('actor_id', '=', customer.id)
        .execute();
    }
  });

  it('enforces payment and admin policy at the HTTP boundary', async () => {
    const order = await placed('unpaid');
    const rejected = await status(order.id, 'ACCEPTED', restaurant);
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject(expectError('PAYMENT_REQUIRED'));
    expect((await status(order.id, 'ACCEPTED', admin)).statusCode).toBe(403);
    expect((await status(order.id, 'CANCELLED', admin)).statusCode).toBe(400);
    expect(await history(order.id)).toHaveLength(1);
    expect((await status(order.id, 'CANCELLED', customer)).statusCode).toBe(
      200,
    );
    expect(
      (await status(order.id, 'ACCEPTED', restaurant)).json(),
    ).toMatchObject(expectError('ORDER_ALREADY_TERMINAL'));
    expect(await history(order.id)).toHaveLength(2);
  });

  it('rolls back creation and its key after an initial history failure, then retries', async () => {
    const ordersBefore = await db.selectFrom('orders').select('id').execute();
    const linesBefore = await db
      .selectFrom('order_items')
      .select('order_id')
      .execute();
    await sql`ALTER TABLE order_events ADD CONSTRAINT injected_initial_failure
      CHECK (status <> 'PLACED') NOT VALID`.execute(db);
    try {
      const failed = await create('creation-rollback');
      expect(failed.statusCode).toBe(500);
      expect(failed.json()).toMatchObject(expectError('INTERNAL_ERROR'));
      expect(failed.body).not.toContain('injected_initial_failure');
      expect(await db.selectFrom('orders').select('id').execute()).toEqual(
        ordersBefore,
      );
      expect(
        await db.selectFrom('order_items').select('order_id').execute(),
      ).toEqual(linesBefore);
      expect(
        await db
          .selectFrom('order_creation_keys')
          .select('order_id')
          .where('idempotency_key', '=', 'creation-rollback')
          .execute(),
      ).toEqual([]);
    } finally {
      await sql`ALTER TABLE order_events DROP CONSTRAINT injected_initial_failure`.execute(
        db,
      );
    }
    expect(await history((await placed('creation-rollback')).id)).toHaveLength(
      1,
    );
  });

  it('rolls back status, version and history when history or dispatch cannot be written', async () => {
    const { id } = await placed('transition-rollback', true);
    await sql`ALTER TABLE order_events ADD CONSTRAINT injected_history_failure
      CHECK (status <> 'ACCEPTED') NOT VALID`.execute(db);
    try {
      expect((await status(id, 'ACCEPTED', restaurant)).statusCode).toBe(500);
      expect((await read(id, restaurant)).json()).toMatchObject({
        status: 'PLACED',
      });
      expect(await history(id)).toHaveLength(1);
    } finally {
      await sql`ALTER TABLE order_events DROP CONSTRAINT injected_history_failure`.execute(
        db,
      );
    }
    expect((await status(id, 'ACCEPTED', restaurant)).statusCode).toBe(200);
    await sql`ALTER TABLE dispatch_requests ADD CONSTRAINT injected_handoff_failure CHECK (false) NOT VALID`.execute(
      db,
    );
    try {
      expect((await status(id, 'READY', restaurant)).statusCode).toBe(500);
      expect((await read(id, restaurant)).json()).toMatchObject({
        status: 'ACCEPTED',
      });
      expect(await history(id)).toHaveLength(2);
      expect(await handoff(id)).toEqual([]);
      expect(
        await db
          .selectFrom('orders')
          .select('version')
          .where('id', '=', id)
          .executeTakeFirst(),
      ).toEqual({ version: 2 });
    } finally {
      await sql`ALTER TABLE dispatch_requests DROP CONSTRAINT injected_handoff_failure`.execute(
        db,
      );
    }
    expect((await status(id, 'READY', restaurant)).statusCode).toBe(200);
    expect(await handoff(id)).toMatchObject([
      { ready_sequence: 3, invalidated_at: null },
    ]);
  });

  it('invalidates dispatch and records a paid cancellation without overwriting payment evidence', async () => {
    const { id } = await placed('paid-cancellation', true);
    expect((await status(id, 'ACCEPTED', restaurant)).statusCode).toBe(200);
    expect((await status(id, 'READY', restaurant)).statusCode).toBe(200);
    expect(
      (await status(id, 'CANCELLED', restaurant, 'Closing')).statusCode,
    ).toBe(409);
    const cancelled = await status(
      id,
      'CANCELLED',
      admin,
      '  Kitchen closed  ',
    );
    expect(cancelled.statusCode).toBe(200);
    const order = cancelled.json<OrderResponse>();
    expect(order).toMatchObject({
      status: 'CANCELLED',
      payment_status: 'SUCCEEDED',
      refund_required: true,
    });
    expect(await handoff(id)).toMatchObject([
      { invalidated_at: new Date(order.updated_at) },
    ]);
    expect(await history(id)).toMatchObject([
      { sequence: 1, status: 'PLACED' },
      { sequence: 2, status: 'ACCEPTED' },
      { sequence: 3, status: 'READY' },
      {
        sequence: 4,
        previous_status: 'READY',
        status: 'CANCELLED',
        actor_id: admin.id,
        occurred_at: new Date(order.updated_at),
        reason: 'Kitchen closed',
      },
    ]);
  });

  async function waitForLocks(queryPattern: string, sessions: number) {
    const started = performance.now();
    do {
      const result = await sql<{ sessions: number }>`
        SELECT count(DISTINCT application_name)::integer AS sessions FROM pg_stat_activity
        WHERE application_name IN (${appNames[0]}, ${appNames[1]}) AND wait_event_type = 'Lock'
          AND query LIKE ${queryPattern}
      `.execute(db);
      if (result.rows[0]?.sessions === sessions) return;
      await setImmediate();
    } while (performance.now() - started < 1_500);
    throw new Error(
      'Both API instances did not reach the expected PostgreSQL lock.',
    );
  }

  async function overlap<T>(
    lock: RawBuilder<unknown>,
    pattern: string,
    start: () => Promise<T>,
  ) {
    const { pending } = await db.transaction().execute(async (tx) => {
      await lock.execute(tx);
      const pending = start();
      await waitForLocks(pattern, 2);
      return { pending };
    });
    return pending;
  }

  it('serializes same-key requests with different payloads across both app pools', async () => {
    const before = await counts();
    const attempts = Array.from({ length: 12 }, (_, i) =>
      i % 2 ? total : total + 1,
    );
    const responses = await overlap(
      sql`LOCK TABLE order_events IN SHARE MODE`,
      '%order_%',
      () =>
        Promise.all(
          attempts.map((amount, i) =>
            create(
              'mixed-race',
              {
                restaurant_id: restaurant.id,
                total: amount,
              },
              customer,
              i % 2,
            ),
          ),
        ),
    );
    const winners = responses.filter(({ statusCode }) => statusCode === 201);
    expect(winners).toHaveLength(1);
    const order = winners[0]!.json<OrderResponse>();
    for (const [index, response] of responses.entries()) {
      if (attempts[index] === order.total) {
        expect([200, 201]).toContain(response.statusCode);
        expect(response.json()).toEqual(order);
      } else {
        expect(response.statusCode).toBe(409);
        expect(response.json()).toMatchObject(
          expectError('IDEMPOTENCY_CONFLICT'),
        );
      }
    }
    expect(await history(order.id)).toHaveLength(1);
    expect(await counts()).toEqual({
      orders: before.orders + 1,
      events: before.events + 1,
      items: before.items,
    });
  });

  it('creates independent orders for two customers concurrently sharing a key', async () => {
    const responses = await Promise.all([
      create('cross-customer', canonical(), customer, 0),
      create('cross-customer', canonical(), customerTwo, 1),
    ]);
    expect(responses.map(({ statusCode }) => statusCode)).toEqual([201, 201]);
    const ids = responses.map((response) => response.json<OrderResponse>().id);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(await history(id)).toHaveLength(1);
  });

  it('serializes paid acceptance and READY races with one event and handoff per transition', async () => {
    const { id } = await placed('status-races', true);
    for (const target of ['ACCEPTED', 'READY'] as const) {
      const responses = await overlap(
        sql`SELECT id FROM orders WHERE id = ${id} FOR UPDATE`,
        '%from "orders"%for update%',
        () =>
          Promise.all([
            status(id, target, restaurant, undefined, 0),
            status(id, target, restaurant, undefined, 1),
          ]),
      );
      expect(responses.map(({ statusCode }) => statusCode).sort()).toEqual([
        200, 409,
      ]);
      expect(
        responses.find(({ statusCode }) => statusCode === 409)?.json(),
      ).toMatchObject(expectError('INVALID_ORDER_TRANSITION'));
    }
    expect(await history(id)).toMatchObject([
      { sequence: 1, status: 'PLACED' },
      { sequence: 2, previous_status: 'PLACED', status: 'ACCEPTED' },
      { sequence: 3, previous_status: 'ACCEPTED', status: 'READY' },
    ]);
    expect(await handoff(id)).toMatchObject([
      { ready_sequence: 3, invalidated_at: null },
    ]);
  });

  it('serializes customer cancellation versus restaurant acceptance without assuming the winner', async () => {
    const { id } = await placed('accept-cancel', true);
    const [accept, cancel] = await overlap(
      sql`SELECT id FROM orders WHERE id = ${id} FOR UPDATE`,
      '%from "orders"%for update%',
      () =>
        Promise.all([
          status(id, 'ACCEPTED', restaurant, undefined, 0),
          status(id, 'CANCELLED', customer, undefined, 1),
        ]),
    );
    expect([accept.statusCode, cancel.statusCode].sort()).toEqual([200, 409]);
    const winner = accept.statusCode === 200 ? 'ACCEPTED' : 'CANCELLED';
    const current = (await read(id, customer)).json<OrderResponse>();
    expect(current).toMatchObject({
      status: winner,
      payment_status: 'SUCCEEDED',
      refund_required: winner === 'CANCELLED',
    });
    expect(await history(id)).toMatchObject([
      { sequence: 1, status: 'PLACED' },
      { sequence: 2, previous_status: 'PLACED', status: winner },
    ]);
    expect(await handoff(id)).toEqual([]);
  });

  it.each([true, false])(
    'smoke measures 100 concurrent creates (same key = %s)',
    async (sameKey) => {
      const prefix = sameKey ? 'bench-shared-' : 'bench-distinct-';
      const prefixKeys = Array.from(
        { length: 100 },
        (_, index) => prefix + (sameKey ? '0' : index),
      );
      const before = await counts();
      const started = performance.now();
      const results = await Promise.all(
        prefixKeys.map(async (key, index) => {
          const start = performance.now();
          const response = await create(key, canonical(), customer, index % 2);
          return { response, ms: performance.now() - start };
        }),
      );
      const duration = performance.now() - started;
      const orderCount = sameKey ? 1 : 100;
      const codes = results.map(({ response }) => response.statusCode);
      expect(codes.filter((code) => code === 201)).toHaveLength(orderCount);
      expect(codes.filter((code) => code === 200)).toHaveLength(
        100 - orderCount,
      );
      expect(await counts()).toEqual({
        orders: before.orders + orderCount,
        events: before.events + orderCount,
        items: before.items + orderCount,
      });
      const orders = await db
        .selectFrom('order_creation_keys')
        .innerJoin('orders', 'orders.id', 'order_creation_keys.order_id')
        .select('orders.id')
        .where('idempotency_key', 'like', prefix + '%')
        .execute();
      expect(orders).toHaveLength(orderCount);
      const ids = orders.map(({ id }) => id);
      expect(
        new Set(
          results.map(({ response }) => response.json<OrderResponse>().id),
        ),
      ).toEqual(new Set(ids));
      const events = await db
        .selectFrom('order_events')
        .select(['status', 'sequence', 'order_id'])
        .where('order_id', 'in', ids)
        .execute();
      expect(events).toHaveLength(orderCount);
      expect(new Set(events.map((event) => event.order_id))).toEqual(
        new Set(ids),
      );
      expect(
        events.every(
          (event) => event.status === 'PLACED' && event.sequence === 1,
        ),
      ).toBe(true);
      const lines = await db
        .selectFrom('order_items')
        .select('order_id')
        .where('order_id', 'in', ids)
        .execute();
      expect(lines).toHaveLength(orderCount);
      expect(new Set(lines.map((line) => line.order_id))).toEqual(new Set(ids));
      const latencies = results.map(({ ms }) => ms).sort((a, b) => a - b);
      process.stdout.write(
        `Order smoke ${JSON.stringify({
          mode: sameKey ? 'shared' : 'distinct',
          attempted: codes.length,
          created: codes.filter((code) => code === 201).length,
          replayed: codes.filter((code) => code === 200).length,
          expectedConflicts: 0,
          unexpectedErrors: codes.filter((code) => code !== 200 && code !== 201)
            .length,
          committed: orders.length,
          initialEvents: events.length,
          itemRows: lines.length,
          wallMs: Number(duration.toFixed(2)),
          p50Ms: Number(latencies[49]!.toFixed(2)),
          p95Ms: Number(latencies[94]!.toFixed(2)),
          p99Ms: Number(latencies[98]!.toFixed(2)),
        })}\n`,
      );
    },
  );
});
