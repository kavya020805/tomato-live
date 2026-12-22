import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql } from 'kysely';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  it,
  vi,
} from 'vitest';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { createDatabase, openDatabase } from '../../src/db/database.ts';
import { migrateToLatest } from '../../src/db/migrations.ts';
import { processOne } from '../../src/dispatch/process.ts';
import type { DeliveryEta } from '../../src/eta/estimate.ts';
import { issueToken } from '../../src/identity/auth.ts';
import { createLogger } from '../../src/logger.ts';
import { testEnv } from '../support/config.ts';
import { sign } from '../support/payment.ts';
import { openTracking, trackingPath } from '../support/sse.ts';
import { postgisImage } from './postgis-image.ts';

type Stream = Awaited<ReturnType<typeof openTracking>>;
type Actor = { id: string; token: string };
const log = createLogger('silent');
let pg: StartedPostgreSqlContainer;
let db: ReturnType<typeof openDatabase>;
let config: ReturnType<typeof loadConfig>;
let a: ReturnType<typeof createApp>;
let b: ReturnType<typeof createApp>;
let first: string;
let second: string;
const streams: Stream[] = [];
let holdRead: (() => Promise<void>) | undefined;
let blockWrite = false;

async function adminActor() {
  const actor = { id: randomUUID(), role: 'ADMIN' } as const;
  await db
    .insertInto('actors')
    .values({ ...actor, eval_batch_id: null })
    .execute();
  return { ...actor, token: issueToken(a.jwt, actor) };
}

beforeAll(async () => {
  pg = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  config = loadConfig({
    ...testEnv,
    DATABASE_URL: pg.getConnectionUri(),
    ENABLE_EVAL_ENDPOINTS: 'true',
    LOG_LEVEL: 'silent',
    TRACKING_MAX_STREAMS_PER_ACTOR: '2',
    TRACKING_MAX_STREAMS: '3',
    TRACKING_HEARTBEAT_SECONDS: '5',
  });
  db = openDatabase(config.databaseUrl, log);
  expect((await migrateToLatest(db)).error).toBeUndefined();
});

beforeEach(async () => {
  await sql`TRUNCATE actors CASCADE`.execute(db);
  const database = createDatabase(config.databaseUrl, log);
  a = createApp(config, {
    database: {
      ...database,
      db: database.db.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (
            result.rows[0] &&
            'state' in result.rows[0] &&
            'active' in result.rows[0]
          )
            await holdRead?.();
          return result;
        },
      }),
    },
  });
  a.addHook('onRequest', async (request, reply) => {
    if (!request.url.endsWith('/track')) return;
    const actual = reply.raw.write.bind(reply.raw);
    vi.spyOn(reply.raw, 'write').mockImplementation((...args) =>
      blockWrite && String(args[0]).includes('event: payment')
        ? false
        : actual(...args),
    );
  });
  b = createApp(config);
  [first, second] = await Promise.all([
    a.listen({ host: '127.0.0.1', port: 0 }),
    b.listen({ host: '127.0.0.1', port: 0 }),
  ]);
});

afterEach(async () => {
  holdRead = undefined;
  blockWrite = false;
  for (const stream of streams.splice(0)) stream.close();
  await Promise.all([a.close(), b.close()]);
});

afterAll(async () => {
  await db?.destroy();
  await pg?.stop();
});

function request(
  path: string,
  token?: string,
  data?: object,
  headers?: Record<string, string>,
  base = second,
) {
  return fetch(base + path, {
    method: data ? 'POST' : 'GET',
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(data ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(data ? { body: JSON.stringify(data) } : {}),
    signal: AbortSignal.timeout(8_000),
  });
}

async function fixture() {
  const response = await request('/api/eval/actors', undefined, {
    riders: 2,
    restaurants: 1,
    customers: 2,
    near: { lat: 23.02, lng: 72.57 },
    rider_capacity: 2,
  });
  expect(response.status).toBe(200);
  const {
    riders: [rider, otherRider],
    restaurants: [store],
    customers: [customer, other],
  } = (await response.json()) as Record<
    'riders' | 'restaurants' | 'customers',
    Actor[]
  >;
  return {
    rider: rider!,
    otherRider: otherRider!,
    store: store!,
    customer: customer!,
    other: other!,
  };
}

async function create(customer: Actor, store: Actor) {
  const response = await request(
    '/api/orders',
    customer.token,
    { restaurant_id: store.id, total: 100 },
    { 'idempotency-key': randomUUID() },
  );
  expect(response.status).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

async function pay(order: string) {
  const data = {
    id: randomUUID(),
    type: 'payment.succeeded',
    data: { order_id: order, amount: 100 },
  };
  const response = await request('/api/payments/webhook', undefined, data, {
    'x-signature': sign(Buffer.from(JSON.stringify(data))),
  });
  expect(response.status).toBe(200);
  await response.body?.cancel();
}

async function status(
  order: string,
  actor: Actor,
  value: string,
  expected = 200,
) {
  const response = await request(`/api/orders/${order}/status`, actor.token, {
    status: value,
    ...(value === 'CANCELLED' ? { reason: 'Cancelled in tracking test' } : {}),
  });
  expect(response.status).toBe(expected);
  await response.body?.cancel();
}

async function ping(
  rider: Actor,
  point = { lat: 23.02, lng: 72.57 },
  observed_at?: string,
  expected = 200,
) {
  const response = await request(
    `/api/riders/${rider.id}/location`,
    rider.token,
    { ...point, ...(observed_at ? { observed_at } : {}) },
  );
  expect(response.status).toBe(expected);
  return response.json() as Promise<{ received_at: string }>;
}

async function offer(order: string, rider: Actor) {
  expect(await processOne(db, 3000)).toBe('offered');
  const response = await request(`/api/riders/${rider.id}/offers`, rider.token);
  expect(response.status).toBe(200);
  const { offers } = (await response.json()) as {
    offers: { offer_id: string; order_id: string }[];
  };
  const result = offers.find((entry) => entry.order_id === order);
  expect(result).toBeDefined();
  return `/api/riders/${rider.id}/offers/${result!.offer_id}/accept`;
}

async function accept(path: string, rider: Actor, expected = 200) {
  const response = await request(path, rider.token, {});
  expect(response.status).toBe(expected);
  await response.body?.cancel();
}

async function track(order: string, actor: Actor, base = first, last?: string) {
  const stream = await openTracking(base, order, actor.token, last);
  streams.push(stream);
  return stream;
}

async function frame(
  stream: Stream,
  event: string,
  data: Record<string, unknown> = {},
) {
  let result = await stream.next();
  while (
    (result?.event === 'heartbeat' && event !== 'heartbeat') ||
    (result?.event === 'eta' && event !== 'eta' && event !== 'heartbeat')
  )
    result = await stream.next();
  expect(result).toMatchObject({ event, data });
  return result!;
}

async function listenerPid(exclude = -1) {
  let pid: number | undefined;
  await expect
    .poll(
      async () => {
        const { rows } = await sql<{
          pid: number;
        }>`SELECT pid FROM pg_stat_activity
      WHERE application_name = 'tomato-tracking' AND state = 'idle' AND query = 'LISTEN tomato_tracking' AND pid <> ${exclude}`.execute(
          db,
        );
        if (rows.length === 1) pid = rows[0]!.pid;
        return rows.length;
      },
      { timeout: 5000 },
    )
    .toBe(1);
  return pid!;
}

it('rejects credentials, wrong roles, ownership, malformed input and query tokens before opening SSE', async () => {
  const { store, customer, other, rider } = await fixture();
  const order = await create(customer, store);
  const admin = await adminActor();
  const iat = Math.floor(Date.now() / 1000) - 10;
  const expired = a.jwt.sign(
    { sub: customer.id, role: 'CUSTOMER', iat },
    { expiresIn: '1s' },
  );
  for (const [id, token, code, headers] of [
    [order, undefined, 401],
    [order, 'invalid', 401],
    [order, expired, 401],
    [order, store.token, 403],
    [order, rider.token, 403],
    [order, admin.token, 403],
    [order, other.token, 404],
    [randomUUID(), customer.token, 404],
    ['invalid', customer.token, 400],
    [order, customer.token, 400, { 'last-event-id': 'v1.invalid' }],
    [order, customer.token, 400, { 'last-event-id': `v1:${order}:1:status` }],
    [order, customer.token, 400, { 'last-event-id': 'a'.repeat(161) }],
  ] as const) {
    const response = await request(
      trackingPath(id),
      token,
      undefined,
      headers,
      first,
    );
    expect(response.status).toBe(code);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toMatchObject({
      error: { request_id: expect.any(String) },
    });
  }
  await db
    .updateTable('actors')
    .set({ active: false })
    .where('id', '=', customer.id)
    .execute();
  expect((await request(trackingPath(order), customer.token)).status).toBe(401);
  expect(
    (await request(trackingPath(order) + '?access_token=example')).status,
  ).toBe(401);
});

it('streams payment, status, assignment, movement and terminal events across independent pools', async () => {
  const { store, customer, rider, otherRider } = await fixture();
  const order = await create(customer, store);
  const watch = await track(order, customer);
  expect(watch.response.headers.get('cache-control')).toBe(
    'no-cache, no-store, no-transform',
  );
  expect(watch.response.headers.get('x-accel-buffering')).toBe('no');
  const start = await frame(watch, 'snapshot', {
    status: 'PLACED',
    payment_status: 'PENDING',
    location: null,
    eta: {
      stage: 'AWAITING_PAYMENT',
      remaining_seconds: null,
      reason: 'PAYMENT_REQUIRED',
    },
  });
  await listenerPid();
  await pay(order);
  await frame(watch, 'payment', { payment_status: 'SUCCEEDED' });
  expect(
    (
      await frame(watch, 'eta', {
        eta: {
          stage: 'AWAITING_ACCEPTANCE',
          remaining_seconds: expect.any(Number),
        },
      })
    ).id,
  ).toBeUndefined();
  const paid = await track(order, customer, second);
  await frame(paid, 'snapshot', {
    status: 'PLACED',
    payment_status: 'SUCCEEDED',
    location: null,
  });
  paid.close();
  await status(order, store, 'ACCEPTED');
  await frame(watch, 'status', { status: 'ACCEPTED', sequence: 2 });
  await frame(watch, 'eta', { eta: { stage: 'PREPARING' } });
  const accepted = await track(order, customer, second);
  await frame(accepted, 'snapshot', { status: 'ACCEPTED', rider_id: null });
  accepted.close();
  await status(order, store, 'READY');
  await frame(watch, 'status', { status: 'READY', sequence: 3 });
  await frame(watch, 'eta', {
    eta: { stage: 'AWAITING_RIDER', reason: 'DISPATCH_WAIT' },
  });
  await ping(rider);
  const acceptPath = await offer(order, rider);
  await ping(otherRider);
  const pending = await track(order, customer, second);
  await frame(pending, 'snapshot', {
    status: 'READY',
    rider_id: null,
    location: null,
  });
  pending.close();
  await accept(acceptPath, rider);
  await frame(watch, 'assignment', { rider_id: rider.id });
  await frame(watch, 'location', { location_fresh: true });
  await frame(watch, 'eta', { eta: { stage: 'TO_RESTAURANT' } });
  const moved = await ping(rider, { lat: 23.0202, lng: 72.5702 });
  await frame(watch, 'location', {
    location: { lat: 23.0202, received_at: moved.received_at },
  });
  watch.close();
  await status(order, rider, 'PICKED_UP');
  await ping(rider, { lat: 23.0203, lng: 72.57 });
  const resumed = await track(order, customer, second, start.id);
  for (const status of ['ACCEPTED', 'READY', 'PICKED_UP'])
    expect(
      (await frame(resumed, 'status', { status })).data.eta,
    ).toBeUndefined();
  const snapshot = await frame(resumed, 'snapshot', {
    status: 'PICKED_UP',
    location: { lat: 23.0203 },
    eta: { stage: 'TO_CUSTOMER' },
  });
  const {
    updated_at: updated,
    estimated_arrival_at: arrival,
    ...eta
  } = snapshot.data.eta as DeliveryEta;
  expect(Date.parse(String(arrival)) - Date.parse(updated)).toBe(
    eta.remaining_seconds! * 1000,
  );
  const read = await request(
    `/api/orders/${order}`,
    customer.token,
    undefined,
    undefined,
    first,
  );
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({ eta });
  await status(order, rider, 'DELIVERED');
  const completed = await frame(resumed, 'completed', {
    status: 'DELIVERED',
    sequence: 5,
    eta: { stage: 'DELIVERED', method: 'ACTUAL', remaining_seconds: 0 },
  });
  expect(
    (completed.data.eta as { estimated_arrival_at: string })
      .estimated_arrival_at,
  ).toBe(new Date(String(completed.data.occurred_at)).toISOString());
  await ping(rider);
  expect(await resumed.next()).toBeNull();
  const final = await track(order, customer, first, start.id);
  for (const status of ['ACCEPTED', 'READY', 'PICKED_UP'])
    await frame(final, 'status', { status });
  await frame(final, 'completed', { eta: { remaining_seconds: 0 } });
  await frame(final, 'snapshot', {
    status: 'DELIVERED',
    rider_id: null,
    location: null,
  });
  expect(await final.next()).toBeNull();
});

it('coalesces duplicate wake-ups and detects offline and fresh again without losing the assignment', async () => {
  const { store, customer, rider } = await fixture();
  const order = await create(customer, store);
  await pay(order);
  await status(order, store, 'ACCEPTED');
  await status(order, store, 'READY');
  const observed = new Date().toISOString();
  await ping(rider, undefined, observed);
  await accept(await offer(order, rider), rider);
  // Approach the real freshness deadline without changing the 60-second policy.
  await sql`UPDATE rider_locations SET received_at = statement_timestamp() - interval '58 seconds'`.execute(
    db,
  );
  const watch = await track(order, customer);
  await frame(watch, 'snapshot', { rider_id: rider.id, location_fresh: true });
  await listenerPid();
  await ping(rider, undefined, observed, 409);
  for (let i = 0; i < 3; i++)
    await sql`SELECT pg_notify('tomato_tracking', ${'rider:' + rider.id})`.execute(
      db,
    );
  await frame(watch, 'location', { location_fresh: false, location: null });
  await frame(watch, 'eta', {
    eta: { reason: 'RIDER_OFFLINE', remaining_seconds: null },
  });
  const offline = await track(order, customer, second);
  await frame(offline, 'snapshot', {
    rider_id: rider.id,
    location: null,
    location_fresh: false,
  });
  await ping(rider, { lat: 23.0204, lng: 72.57 });
  await frame(watch, 'location', {
    location_fresh: true,
    location: { lat: 23.0204 },
  });
  await frame(watch, 'eta', {
    eta: { stage: 'TO_RESTAURANT', remaining_seconds: expect.any(Number) },
  });
});

it('publishes shorter and longer legs as an assigned rider moves, then switches legs at pickup', async () => {
  const { store, customer, rider } = await fixture();
  const order = await create(customer, store);
  const {
    rows: [pickup],
  } = await sql<{ lat: number; lng: number }>`
    SELECT ST_Y(pickup_location::geometry) AS lat, ST_X(pickup_location::geometry) AS lng
    FROM orders WHERE id = ${order}
  `.execute(db);
  const point = (offset: number) => ({
    lat: pickup!.lat - offset,
    lng: pickup!.lng,
  });
  await pay(order);
  await status(order, store, 'ACCEPTED');
  await status(order, store, 'READY');
  await ping(rider, point(0.008));
  await accept(await offer(order, rider), rider);
  const watch = await track(order, customer);
  const first = (await frame(watch, 'snapshot')).data.eta as DeliveryEta;
  expect(first.stage).toBe('TO_RESTAURANT');
  await ping(rider, point(0.003));
  await frame(watch, 'location', { location: point(0.003) });
  const closer = (await frame(watch, 'eta')).data.eta as DeliveryEta;
  expect(closer.remaining_seconds!).toBeLessThan(first.remaining_seconds!);
  await ping(rider, point(0.008));
  await frame(watch, 'location', { location: point(0.008) });
  const farther = (await frame(watch, 'eta')).data.eta as DeliveryEta;
  expect(farther.remaining_seconds!).toBeGreaterThan(closer.remaining_seconds!);
  await status(order, rider, 'PICKED_UP');
  await frame(watch, 'status', { status: 'PICKED_UP' });
  const direct = (await frame(watch, 'eta')).data.eta as DeliveryEta;
  expect(direct.stage).toBe('TO_CUSTOMER');
  expect(direct.remaining_seconds!).toBeLessThan(farther.remaining_seconds!);
});

it('recovers a listener session and missed update with a bounded shared reconciliation', async () => {
  const { store, customer } = await fixture();
  const order = await create(customer, store);
  const watch = await track(order, customer);
  await frame(watch, 'snapshot');
  const pid = await listenerPid();
  await db.transaction().execute(async (tx) => {
    await sql`SELECT pg_terminate_backend(${pid}, 1000)`.execute(tx);
    await tx
      .updateTable('orders')
      .set({ payment_status: 'SUCCEEDED' })
      .where('id', '=', order)
      .execute();
  });
  await frame(watch, 'payment', { payment_status: 'SUCCEEDED' });
  expect(await listenerPid(pid)).not.toBe(pid);
  const result = await sql<{
    count: number;
  }>`SELECT count(*)::int FROM pg_stat_activity WHERE application_name = 'tomato-tracking'`.execute(
    db,
  );
  expect(result.rows[0]?.count).toBe(1);
});

it('suppresses a completed stale database read when cancellation has already invalidated it', async () => {
  const { store, customer, rider } = await fixture();
  const admin = await adminActor();
  const order = await create(customer, store);
  await pay(order);
  await status(order, store, 'ACCEPTED');
  await status(order, store, 'READY');
  await ping(rider);
  await accept(await offer(order, rider), rider);
  const watch = await track(order, customer);
  await frame(watch, 'snapshot', { location_fresh: true });
  await listenerPid();

  const parked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  holdRead = async () => {
    holdRead = undefined;
    parked.resolve();
    await release.promise;
  };
  try {
    await ping(rider, { lat: 23.0205, lng: 72.57 });
    await parked.promise;
    await status(order, admin, 'CANCELLED');
    // Let the local listener process the committed wake before returning the old result.
    await delay(100);
  } finally {
    release.resolve();
  }
  await frame(watch, 'cancelled', {
    status: 'CANCELLED',
    eta: {
      stage: 'CANCELLED',
      remaining_seconds: null,
      reason: 'ORDER_CANCELLED',
    },
  });
  await ping(rider);
  expect(await watch.next()).toBeNull();
  const final = await track(order, customer);
  await frame(final, 'snapshot', {
    status: 'CANCELLED',
    rider_id: null,
    location: null,
  });
  expect(await final.next()).toBeNull();
});

it('reconciles an update committed while the first authorized snapshot was in flight', async () => {
  const { customer, store } = await fixture();
  const order = await create(customer, store);
  const parked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  holdRead = async () => {
    holdRead = undefined;
    parked.resolve();
    await release.promise;
  };
  const opening = track(order, customer);
  try {
    await parked.promise;
    await listenerPid();
    await pay(order);
  } finally {
    release.resolve();
  }
  const watch = await opening;
  const snapshot = await frame(watch, 'snapshot');
  if (snapshot.data.payment_status === 'PENDING')
    await frame(watch, 'payment', { payment_status: 'SUCCEEDED' });
  else expect(snapshot.data.payment_status).toBe('SUCCEEDED');
});

it('expires and revokes already authorized streams and releases stream limits', async () => {
  const { customer, store, other } = await fixture();
  const order = await create(customer, store);
  const otherOrder = await create(other, store);
  const iat = Math.floor(Date.now() / 1000);
  const token = a.jwt.sign(
    { sub: customer.id, role: 'CUSTOMER', iat },
    { expiresIn: '3s' },
  );
  const expires = await track(order, { ...customer, token });
  await frame(expires, 'snapshot');
  const revoked = await track(order, customer);
  await frame(revoked, 'snapshot');
  const foreignCursor = await track(
    otherOrder,
    other,
    first,
    `v1.${order}.1.status`,
  );
  await frame(foreignCursor, 'snapshot', { order_id: otherOrder });
  expect(
    (
      await request(
        trackingPath(order),
        customer.token,
        undefined,
        undefined,
        first,
      )
    ).status,
  ).toBe(429);
  await frame(expires, 'stream_closed', { reason: 'token_expired' });
  expect(await expires.next()).toBeNull();
  for (let i = 0; i < 3; i++) {
    const repeated = await track(order, customer);
    await frame(repeated, 'snapshot');
    repeated.close();
    await expect
      .poll(async () => {
        const response = await request(
          trackingPath(otherOrder),
          customer.token,
          undefined,
          undefined,
          first,
        );
        await response.body?.cancel();
        return response.status;
      })
      .toBe(404);
  }
  await db
    .updateTable('actors')
    .set({ active: false })
    .where('id', '=', customer.id)
    .execute();
  await frame(revoked, 'stream_closed', { reason: 'access_revoked' });
  expect(await revoked.next()).toBeNull();
});

it('shares a capacity-two rider without sharing either order or its customer data', async () => {
  const { customer, other, store, rider } = await fixture();
  const firstOrder = await create(customer, store);
  const secondOrder = await create(other, store);
  await ping(rider);
  async function assign(id: string) {
    await pay(id);
    await status(id, store, 'ACCEPTED');
    await status(id, store, 'READY');
    await accept(await offer(id, rider), rider);
  }
  await assign(firstOrder);
  const one = await track(firstOrder, customer);
  await frame(one, 'snapshot', {
    order_id: firstOrder,
    rider_id: rider.id,
    eta: { reason: null },
  });
  await assign(secondOrder);
  const shared = await frame(one, 'eta', {
    order_id: firstOrder,
    eta: { confidence: 'LOW', reason: 'MULTIPLE_ASSIGNMENTS' },
  });
  expect(JSON.stringify(shared.data)).not.toContain(secondOrder);
  const two = await track(secondOrder, other);
  await frame(two, 'snapshot', {
    order_id: secondOrder,
    rider_id: rider.id,
    eta: { confidence: 'LOW', reason: 'MULTIPLE_ASSIGNMENTS' },
  });
  await ping(rider, { lat: 23.0206, lng: 72.57 });
  for (const [watch, id] of [
    [one, firstOrder],
    [two, secondOrder],
  ] as const) {
    expect((await frame(watch, 'location')).data).toEqual({
      order_id: id,
      location_fresh: true,
      location: { lat: 23.0206, lng: 72.57, received_at: expect.any(String) },
    });
  }
  await status(secondOrder, rider, 'PICKED_UP');
  await frame(two, 'status', { status: 'PICKED_UP' });
  await frame(two, 'eta', {
    eta: { stage: 'TO_CUSTOMER', reason: 'MULTIPLE_ASSIGNMENTS' },
  });
  await status(secondOrder, rider, 'DELIVERED');
  await frame(one, 'eta', { eta: { reason: null } });
  await frame(two, 'completed', { eta: { remaining_seconds: 0 } });
  expect(await two.next()).toBeNull();
});

it('shares time-based ETA refreshes and suppresses unchanged estimates', async () => {
  const { customer, store } = await fixture();
  const order = await create(customer, store);
  await pay(order);
  await status(order, store, 'ACCEPTED');
  await sql`UPDATE order_events SET occurred_at = statement_timestamp() - interval '475 seconds'
    WHERE order_id = ${order} AND status = 'ACCEPTED'`.execute(db);
  const watches = await Promise.all([
    track(order, customer),
    track(order, customer),
  ]);
  for (const watch of watches)
    await frame(watch, 'snapshot', {
      eta: { stage: 'PREPARING', method: 'GEOGRAPHIC_ESTIMATE' },
    });

  const estimates = await Promise.all(
    watches.map((watch) =>
      frame(watch, 'eta', {
        eta: { stage: 'PREPARING', reason: 'PREPARATION_DELAY' },
      }),
    ),
  );
  expect(estimates[0]).toEqual(estimates[1]);
  for (let i = 0; i < 3; i++)
    await sql`SELECT pg_notify('tomato_tracking', ${'order:' + order})`.execute(
      db,
    );
  for (const watch of watches) await frame(watch, 'heartbeat');
});

it('keeps rolled-back lifecycle and offer conversion out of the stream', async () => {
  const { customer, store, rider } = await fixture();
  const order = await create(customer, store);
  const watch = await track(order, customer);
  await frame(watch, 'snapshot');
  await pay(order);
  await frame(watch, 'payment');
  await frame(watch, 'eta', { eta: { stage: 'AWAITING_ACCEPTANCE' } });
  await sql`
    CREATE FUNCTION test_tracking_rollback() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test tracking rollback'; END;
    $$;
    CREATE TRIGGER test_tracking_rollback AFTER INSERT ON order_events
    FOR EACH ROW EXECUTE FUNCTION test_tracking_rollback();
  `.execute(db);
  try {
    await status(order, store, 'ACCEPTED', 500);
    await frame(watch, 'heartbeat');
  } finally {
    await sql`DROP TRIGGER test_tracking_rollback ON order_events`.execute(db);
  }
  await status(order, store, 'ACCEPTED');
  await frame(watch, 'status', { status: 'ACCEPTED' });
  await ping(rider);
  await status(order, store, 'READY');
  await frame(watch, 'status', { status: 'READY' });
  await frame(watch, 'eta', { eta: { stage: 'AWAITING_RIDER' } });
  const path = await offer(order, rider);
  await sql`CREATE TRIGGER test_tracking_rollback AFTER UPDATE OF assigned_at ON dispatch_requests
    FOR EACH ROW EXECUTE FUNCTION test_tracking_rollback()`.execute(db);
  try {
    await accept(path, rider, 500);
    await frame(watch, 'heartbeat');
    const before = await track(order, customer, second);
    await frame(before, 'snapshot', { location: null, rider_id: null });
    before.close();
  } finally {
    await sql`DROP TRIGGER test_tracking_rollback ON dispatch_requests; DROP FUNCTION test_tracking_rollback()`.execute(
      db,
    );
  }
  await accept(path, rider);
  await frame(watch, 'assignment', { rider_id: rider.id });
  await frame(watch, 'location', { location_fresh: true });
});

it('disconnects on write backpressure and resumes without a retained network queue', async () => {
  const { customer, store } = await fixture();
  const order = await create(customer, store);
  const watch = await track(order, customer);
  const initial = await frame(watch, 'snapshot');
  blockWrite = true;
  await pay(order);
  await expect(watch.next()).rejects.toThrow();
  const resumed = await track(order, customer, first, initial.id);
  await frame(resumed, 'snapshot', { payment_status: 'SUCCEEDED' });
  await a.close();
  await frame(resumed, 'stream_closed', { reason: 'shutdown' });
  expect(await resumed.next()).toBeNull();
  const result = await sql<{
    count: number;
  }>`SELECT count(*)::int FROM pg_stat_activity WHERE application_name = 'tomato-tracking'`.execute(
    db,
  );
  expect(result.rows[0]?.count).toBe(0);
});
