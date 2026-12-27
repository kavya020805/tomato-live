import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { reconcile } from '../../scripts/reconcile.ts';
import { createApp } from '../../src/app.ts';
import { loadConfig, supportConfig } from '../../src/config.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrateToLatest } from '../../src/db/migrations.ts';
import {
  closeExpiredSessions,
  closeSession,
  createSession,
  endSession,
} from '../../src/demo/service.ts';
import { endedReason, maxOrdersPerSession } from '../../src/demo/model.ts';
import { processOne } from '../../src/dispatch/process.ts';
import { startWorker } from '../../src/dispatch/worker.ts';
import { issueToken } from '../../src/identity/auth.ts';
import { createLogger } from '../../src/logger.ts';
import { createBudget } from '../../src/support/budget.ts';
import { testEnv } from '../support/config.ts';
import { withProvider } from '../support/local-provider.ts';
import { aiEnv } from '../support/provider.ts';
import { openTracking } from '../support/sse.ts';
import { postgisImage } from './postgis-image.ts';

type Point = { lat: number; lng: number };
type Actor = { id: string; token: string };
type Session = {
  session_id: string;
  expires_at: string;
  max_orders: number;
} & Record<'customer' | 'restaurant' | 'rider', Actor & { location: Point }>;

const lines: string[] = [];
const log = createLogger('info', { write: (line) => lines.push(line) });
let pg: StartedPostgreSqlContainer;
let db: ReturnType<typeof openDatabase>;
let app: ReturnType<typeof createApp>;
let off: ReturnType<typeof createApp>;
let admin: Actor;

const policy = {
  pickupMeters: 1000,
  existingSeconds: 180,
  newSeconds: 240,
  detourPercent: 30,
  savingMeters: 100,
};

beforeAll(async () => {
  pg = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  const env = {
    ...testEnv,
    DATABASE_URL: pg.getConnectionUri(),
    ENABLE_EVAL_ENDPOINTS: 'true',
    BATCHING_ENABLED: 'true',
    SURGE_ENABLED: 'true',
  };
  db = openDatabase(env.DATABASE_URL, log);
  expect((await migrateToLatest(db)).error).toBeUndefined();
  app = createApp(
    loadConfig({
      ...env,
      DEMO_ENABLED: 'true',
      DEMO_MAX_SESSIONS: '4',
      RATE_LIMIT_ENABLED: 'true',
    }),
    { logger: log },
  );
  off = createApp(loadConfig(env), { logger: log });
  await Promise.all([app.ready(), off.ready()]);
});

afterAll(async () => {
  await Promise.all([app?.close(), off?.close(), db?.destroy()]);
  await pg?.stop();
});

beforeEach(async () => {
  await sql`TRUNCATE actors, demo_sessions CASCADE; TRUNCATE rate_limits`.execute(
    db,
  );
  const actor = { id: randomUUID(), role: 'ADMIN' } as const;
  await db
    .insertInto('actors')
    .values({ ...actor, eval_batch_id: null })
    .execute();
  admin = { id: actor.id, token: issueToken(app.jwt, actor) };
});

async function call(
  method: 'GET' | 'POST',
  url: string,
  actor?: Actor,
  payload?: object,
  headers: Record<string, string> = {},
  target = app,
) {
  const response = await target.inject({
    method,
    url,
    headers: {
      ...(actor ? { authorization: 'Bearer ' + actor.token } : {}),
      ...headers,
    },
    ...(payload ? { payload } : {}),
  });
  return { status: response.statusCode, body: response.json() };
}

async function start(): Promise<Session> {
  const { status, body } = await call('POST', '/api/demo/sessions');
  expect(status).toBe(201);
  return body;
}

async function evaluator() {
  const { status, body } = await call('POST', '/api/eval/actors', undefined, {
    riders: 1,
    restaurants: 1,
    customers: 1,
    near: { lat: 23.0337, lng: 72.5569 },
    rider_capacity: 2,
  });
  expect(status).toBe(200);
  return {
    customer: body.customers[0] as Actor,
    restaurant: body.restaurants[0] as Actor,
    rider: body.riders[0] as Actor,
  };
}

const place = (
  customer: Actor,
  restaurant: Actor,
  key: string = randomUUID(),
) =>
  call(
    'POST',
    '/api/orders',
    customer,
    {
      restaurant_id: restaurant.id,
      total: 34900,
      items: [{ name: 'Paneer thali', quantity: 1, unit_price: 34900 }],
    },
    { 'idempotency-key': key },
  );
const pay = (customer: Actor, id: string, payload?: object) =>
  call('POST', `/api/demo/orders/${id}/payment`, customer, payload);
const move = (actor: Actor, id: string, status: string) =>
  call('POST', `/api/orders/${id}/status`, actor, { status });
const ping = (rider: Actor, at: Point) =>
  call('POST', `/api/riders/${rider.id}/location`, rider, at);
const tick = () => processOne(db, 3000, policy);
async function settle() {
  const outcomes: string[] = [];
  for (let i = 0; i < 20; i++) {
    const outcome = await tick();
    if (outcome === 'idle') break;
    outcomes.push(outcome);
  }
  return outcomes;
}

async function ready(session: Pick<Session, 'customer' | 'restaurant'>) {
  const { status, body } = await place(session.customer, session.restaurant);
  expect(status).toBe(201);
  expect((await pay(session.customer, body.id)).status).toBe(200);
  for (const next of ['ACCEPTED', 'READY'])
    expect((await move(session.restaurant, body.id, next)).status).toBe(200);
  return body.id as string;
}

async function accept(rider: Actor, order: string) {
  const { body } = await call('GET', `/api/riders/${rider.id}/offers`, rider);
  const offer = body.offers.find(
    (o: { order_id: string }) => o.order_id === order,
  );
  expect(offer).toBeDefined();
  const accepted = await call(
    'POST',
    `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
    rider,
  );
  expect(accepted.status).toBe(200);
}

const held = async () =>
  (
    await sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM dispatch_offers WHERE slot_limit IS NOT NULL`.execute(
      db,
    )
  ).rows[0]!.n;
const receipts = async () =>
  (await db.selectFrom('payment_events').selectAll().execute()).length;
const expire = (id: string) =>
  sql`UPDATE demo_sessions SET created_at=now()-interval '2 hours',expires_at=now()-interval '1 second' WHERE id=${id}`.execute(
    db,
  );
async function expectConsistent() {
  const { violations } = await reconcile(db);
  expect(Object.entries(violations).filter(([, n]) => n)).toEqual([]);
}

it('offers nothing but its status while the feature is off', async () => {
  const get = await call('GET', '/api/demo', undefined, undefined, {}, off);
  expect(get).toMatchObject({
    status: 200,
    body: { enabled: false, session_seconds: null },
  });
  expect((await call('GET', '/api/demo')).body).toEqual({
    enabled: true,
    session_seconds: 1800,
    max_orders: maxOrdersPerSession,
    features: { batching: true, surge: true, support_ai: false },
    support_ai_questions: 0,
  });
  // Even an existing demonstration gets nothing from a server without the flag.
  const session = await start();
  const order = await place(session.customer, session.restaurant);
  for (const [method, path] of [
    ['POST', '/api/demo/sessions'],
    ['POST', '/api/demo/end'],
    ['GET', '/api/demo/operations'],
    ['POST', `/api/demo/orders/${order.body.id}/payment`],
  ] as const)
    expect(
      (await call(method, path, session.customer, undefined, {}, off)).status,
    ).toBe(404);
  expect(await receipts()).toBe(0);
});

it('delivers a demonstration through the ordinary endpoints and worker', async () => {
  const base = await app.listen({ host: '127.0.0.1', port: 0 });
  const session = await start();
  const { customer, restaurant, rider } = session;
  const order = (await place(customer, restaurant)).body.id as string;
  expect((await move(restaurant, order, 'ACCEPTED')).body.error.code).toBe(
    'PAYMENT_REQUIRED',
  );
  const stream = await openTracking(base, order, customer.token);
  const worker = startWorker(
    db,
    loadConfig({ ...testEnv, BATCHING_ENABLED: 'true' }).dispatch,
    log,
  );
  const events: string[] = [];
  const until = async (event: string) => {
    for (;;) {
      const frame = await stream.next();
      if (!frame) throw new Error(`Stream closed before ${event}`);
      events.push(frame.event);
      if (frame.event === event) return frame;
    }
  };
  try {
    await until('snapshot');
    expect(await pay(customer, order)).toEqual({
      status: 200,
      body: { order_id: order, payment_status: 'SUCCEEDED' },
    });
    await until('payment');
    expect((await ping(rider, session.rider.location)).status).toBe(200);
    await move(restaurant, order, 'ACCEPTED');
    await move(restaurant, order, 'READY');
    await expect
      .poll(
        async () =>
          (await call('GET', `/api/riders/${rider.id}/offers`, rider)).body
            .offers.length,
        { timeout: 10_000 },
      )
      .toBe(1);
    await accept(rider, order);
    expect((await until('assignment')).data).toMatchObject({
      rider_id: rider.id,
    });
    expect((await move(rider, order, 'PICKED_UP')).status).toBe(200);
    expect((await move(rider, order, 'DELIVERED')).status).toBe(200);
    await until('completed');
    await until('stream_closed').catch(() => undefined);
  } finally {
    stream.close();
    await worker.stop();
  }
  expect(
    (await call('GET', `/api/orders/${order}`, customer)).body.status,
  ).toBe('DELIVERED');
  expect(await held()).toBe(0);
  await expectConsistent();
});

it('settles only an order of the caller inside an open demonstration', async () => {
  const [mine, theirs, real] = [
    await start(),
    await start(),
    await evaluator(),
  ];
  const own = (await place(mine.customer, mine.restaurant)).body.id;
  const foreign = (await place(theirs.customer, theirs.restaurant)).body.id;
  const ordinary = (await place(real.customer, real.restaurant)).body.id;
  // Evaluator orders cannot be settled, not even by their own customer.
  for (const [actor, id] of [
    [mine.customer, foreign],
    [mine.customer, ordinary],
    [real.customer, ordinary],
    [real.customer, own],
    [mine.customer, randomUUID()],
  ] as const)
    expect((await pay(actor, id)).body.error?.code).toBe('ORDER_NOT_FOUND');
  for (const actor of [mine.restaurant, mine.rider, admin])
    expect((await pay(actor, own)).status).toBe(403);
  expect((await call('POST', `/api/demo/orders/${own}/payment`)).status).toBe(
    401,
  );
  expect(await receipts()).toBe(0);

  // Nothing the client sends can change the amount, and repeats settle once.
  const results = await Promise.all(
    Array.from({ length: 6 }, () =>
      pay(mine.customer, own, { amount: 1, order_id: ordinary }),
    ),
  );
  for (const { status, body } of results) {
    expect(status).toBe(200);
    expect(body).toEqual({ order_id: own, payment_status: 'SUCCEEDED' });
  }
  const { rows } = await sql<{
    event_id: string;
    amount: number;
    order_id: string;
  }>`SELECT event_id,amount,order_id FROM payment_events`.execute(db);
  expect(rows).toEqual([
    { event_id: `demo_${own}`, amount: 34900, order_id: own },
  ]);
  expect(lines.join('')).not.toMatch(/v1=[0-9a-f]{64}/);
  expect(lines.join('')).not.toContain(testEnv.PAYMENT_WEBHOOK_SECRET);

  const cancelled = (await place(mine.customer, mine.restaurant)).body.id;
  await move(mine.customer, cancelled, 'CANCELLED');
  expect((await pay(mine.customer, cancelled)).status).toBe(409);
  await expire(theirs.session_id);
  expect((await pay(theirs.customer, foreign)).status).toBe(404);
  expect(await receipts()).toBe(1);
  await expectConsistent();
});

it('sends no question from a demonstration to the hosted model by default', async () => {
  await withProvider(
    loadConfig({
      ...testEnv,
      DATABASE_URL: pg.getConnectionUri(),
      ENABLE_EVAL_ENDPOINTS: 'true',
      DEMO_ENABLED: 'true',
    }),
    async ({ base, bodies }) => {
      const request = async (path: string, actor?: Actor, body?: object) => {
        const response = await fetch(base + path, {
          method: body ? 'POST' : 'GET',
          headers: {
            ...(actor ? { authorization: 'Bearer ' + actor.token } : {}),
            ...(body ? { 'content-type': 'application/json' } : {}),
            'idempotency-key': randomUUID(),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        expect(response.ok).toBe(true);
        return response.json();
      };
      const { features } = await request('/api/demo');
      expect(features.support_ai).toBe(false);
      const demo = (await request(
        '/api/demo/sessions',
        undefined,
        {},
      )) as Session;
      const real = await request('/api/eval/actors', undefined, {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 23.0337, lng: 72.5569 },
        rider_capacity: 2,
      });
      const ask = async (customer: Actor, restaurant: Actor) => {
        const order = await request('/api/orders', customer, {
          restaurant_id: restaurant.id,
          total: 100,
        });
        return request('/api/support/ask', customer, {
          order_id: order.id,
          question: 'Where is my order?',
        });
      };
      expect((await ask(demo.customer, demo.restaurant)).mode).toBe(
        'DETERMINISTIC',
      );
      expect(bodies).toHaveLength(0);
      // The competition workflow keeps hosted support on the same server.
      expect((await ask(real.customers[0], real.restaurants[0])).mode).toBe(
        'AI_ASSISTED',
      );
      expect(bodies).toHaveLength(2);
    },
  );
});

it('keeps demonstrations, each other and real actors apart', async () => {
  const [one, two, real] = [await start(), await start(), await evaluator()];
  for (const [customer, restaurant] of [
    [one.customer, two.restaurant],
    [one.customer, real.restaurant],
    [real.customer, one.restaurant],
  ] as const)
    expect((await place(customer, restaurant)).body.error.code).toBe(
      'RESTAURANT_NOT_FOUND',
    );
  const order = (await place(one.customer, one.restaurant)).body.id;
  for (const stranger of [two.customer, two.restaurant, real.customer])
    expect([403, 404]).toContain(
      (await call('GET', `/api/orders/${order}`, stranger)).status,
    );
  expect((await move(two.restaurant, order, 'CANCELLED')).status).not.toBe(200);

  // Only foreign riders are online, all right beside the pickup.
  const demoOrder = await ready(one);
  await ping(two.rider, one.restaurant.location);
  await ping(real.rider, one.restaurant.location);
  expect(await settle()).toEqual(['unavailable']);
  await ping(one.rider, one.rider.location);
  await sql`UPDATE dispatch_requests SET next_attempt_at=now()`.execute(db);
  expect(await settle()).toEqual(['offered']);
  await accept(one.rider, demoOrder);

  // The reverse: a real order ignores the nearest idle demonstration riders.
  const paid = (await place(real.customer, real.restaurant)).body.id;
  await sql`UPDATE rider_locations SET received_at=now()-interval '5 minutes' WHERE rider_id=${real.rider.id}`.execute(
    db,
  );
  await sql`UPDATE orders SET payment_status='SUCCEEDED' WHERE id=${paid}`.execute(
    db,
  );
  await move(real.restaurant, paid, 'ACCEPTED');
  await move(real.restaurant, paid, 'READY');
  expect(await settle()).toEqual(['unavailable']);
  await ping(real.rider, one.restaurant.location);
  await sql`UPDATE dispatch_requests SET next_attempt_at=now() WHERE assigned_at IS NULL`.execute(
    db,
  );
  expect(await settle()).toEqual(['offered']);
  const { body } = await call(
    'GET',
    `/api/riders/${real.rider.id}/offers`,
    real.rider,
  );
  expect(body.offers).toHaveLength(1);
});

it('keeps operational evidence and demonstration evidence separate', async () => {
  const [one, two, real] = [await start(), await start(), await evaluator()];
  const orders = [await ready(one), await ready(one), await ready(one)];
  await ready(two);
  await ping(one.rider, one.rider.location);

  const city = await call('GET', '/api/admin/surge', admin);
  expect(city.body).toMatchObject({
    total_waiting_orders: 0,
    online_riders: 0,
    unique_available_slots: 0,
    zones: [],
  });
  const delays = await call('GET', '/api/admin/delays', admin);
  expect(delays.body).toMatchObject({ items: [], next_after: null });
  const real_order = (await place(real.customer, real.restaurant)).body.id;
  expect(
    (await call('GET', '/api/admin/delays', admin)).body.items.map(
      (item: { order_id: string }) => item.order_id,
    ),
  ).toEqual([real_order]);

  const own = await call('GET', '/api/demo/operations', one.restaurant);
  expect(own.status).toBe(200);
  expect(own.body.pressure).toMatchObject({
    total_waiting_orders: 3,
    online_riders: 1,
    unique_available_slots: 2,
  });
  const [zone] = own.body.pressure.zones;
  expect(zone).toMatchObject({ waiting_orders: 3, level: 'ELEVATED' });
  expect(zone.polygon.length).toBeGreaterThanOrEqual(3);
  expect(
    own.body.delays.items.map((i: { order_id: string }) => i.order_id).sort(),
  ).toEqual(orders.sort());
  // Aggregates only. No coordinates beyond the zone and no actor identity.
  const text = JSON.stringify(own.body);
  for (const actor of [one.customer, one.rider, two.customer, two.rider])
    expect(text).not.toContain(actor.id);

  for (const actor of [real.customer, admin])
    expect((await call('GET', '/api/demo/operations', actor)).status).toBe(403);
  for (const path of ['/api/admin/surge', '/api/admin/delays'])
    for (const actor of [one.customer, one.restaurant, one.rider])
      expect((await call('GET', path, actor)).status).toBe(403);
});

it('bounds orders in a session and sessions on the server', async () => {
  const session = await start();
  const key = randomUUID();
  expect((await place(session.customer, session.restaurant, key)).status).toBe(
    201,
  );
  const burst = await Promise.all(
    Array.from({ length: 6 }, () =>
      place(session.customer, session.restaurant),
    ),
  );
  expect(burst.filter((r) => r.status === 201)).toHaveLength(
    maxOrdersPerSession - 1,
  );
  for (const { status, body } of burst)
    if (status !== 201) expect(body.error.code).toBe('DEMO_ORDER_LIMIT');
  // A retry of an accepted checkout still replays its result.
  expect((await place(session.customer, session.restaurant, key)).status).toBe(
    200,
  );
  const created = await Promise.all(
    Array.from({ length: 8 }, () => createSession(db, 600, 4)),
  );
  expect(created.filter(Boolean)).toHaveLength(3);
  const busy = await call('POST', '/api/demo/sessions');
  expect(busy).toMatchObject({
    status: 503,
    body: { error: { code: 'DEMO_BUSY' } },
  });
});

it('limits how often one address can start a demonstration', async () => {
  const responses = [];
  for (let i = 0; i < 8; i++)
    responses.push((await call('POST', '/api/demo/sessions')).status);
  expect(responses.filter((status) => status === 429)).toHaveLength(2);
});

it('closes abandoned work at every stage and touches nothing else', async () => {
  const [session, other, real] = [
    await start(),
    await start(),
    await evaluator(),
  ];
  const keep = (await place(real.customer, real.restaurant)).body.id;
  const live = await ready(other);
  await ping(session.rider, session.rider.location);
  const first = await ready(session);
  const second = await ready(session);
  await ping(other.rider, other.rider.location);
  expect(await settle()).toEqual(['offered', 'offered', 'offered']);
  await accept(session.rider, first);
  await accept(session.rider, second);
  await move(session.rider, first, 'PICKED_UP');
  const placed = (await place(session.customer, session.restaurant)).body.id;
  expect(await held()).toBe(3);

  expect(await closeExpiredSessions(db)).toBe(0);
  await expire(session.session_id);
  // Two workers can sweep the same session at the same moment.
  const swept = await Promise.all([
    closeExpiredSessions(db),
    closeExpiredSessions(db),
  ]);
  expect(swept[0] + swept[1]).toBe(1);
  expect(await held()).toBe(1);
  const { rows } = await sql<{ id: string; status: string; reason: string }>`
    SELECT o.id,o.status,e.reason FROM orders o JOIN order_events e
      ON e.order_id=o.id AND e.sequence=o.version`.execute(db);
  const state = Object.fromEntries(rows.map((row) => [row.id, row]));
  for (const id of [first, second, placed])
    expect(state[id]).toMatchObject({
      status: 'CANCELLED',
      reason: endedReason,
    });
  expect(state[keep]!.status).toBe('PLACED');
  expect(state[live]!.status).toBe('READY');
  const { rows: routes } =
    await sql`SELECT FROM rider_routes WHERE state='ACTIVE'`.execute(db);
  expect(routes).toHaveLength(0);
  // Nothing is deleted, and nothing keeps polling for a rider.
  expect(rows).toHaveLength(5);
  expect(await settle()).toEqual([]);
  for (const actor of [session.customer, session.restaurant, session.rider])
    expect((await call('GET', '/api/auth/me', actor)).status).toBe(401);
  for (const actor of [other.customer, real.customer, real.rider])
    expect((await call('GET', '/api/auth/me', actor)).status).toBe(200);
  expect(await closeSession(db, session.session_id)).toBe(false);
  expect(await closeSession(db, other.session_id)).toBe(false);
  await expectConsistent();
});

it('ends only its own demonstration on request', async () => {
  const [one, two, real] = [await start(), await start(), await evaluator()];
  await ready(one);
  for (const actor of [real.customer, admin])
    expect((await call('POST', '/api/demo/end', actor)).status).toBe(403);
  expect((await call('POST', '/api/demo/end', one.rider)).body).toEqual({
    ended: true,
  });
  expect((await call('GET', '/api/auth/me', one.customer)).status).toBe(401);
  expect((await call('GET', '/api/auth/me', two.customer)).status).toBe(200);
  await expectConsistent();
});

it('refuses new orders once the session is over', async () => {
  const session = await start();
  await expire(session.session_id);
  expect((await place(session.customer, session.restaurant)).status).toBe(403);
  expect(
    (await call('GET', '/api/demo/operations', session.rider)).status,
  ).toBe(403);
});

it('forbids demonstration links on admins and evaluator batches', async () => {
  const { session_id } = await start();
  await expect(
    sql`UPDATE actors SET demo_session_id=${session_id} WHERE id=${admin.id}`.execute(
      db,
    ),
  ).rejects.toThrow(/demo_actor/);
  const real = await evaluator();
  await expect(
    sql`UPDATE actors SET demo_session_id=${session_id} WHERE id=${real.rider.id}`.execute(
      db,
    ),
  ).rejects.toThrow(/demo_actor/);
});

it('works with only the runtime privileges the release grants', async () => {
  const [, grants = ''] =
    /<<'SQL'\n([\s\S]*?)\nSQL\n/.exec(
      readFileSync('ops/release', 'utf8').replaceAll('\r\n', '\n'),
    ) ?? [];
  const password = randomUUID();
  await sql
    .raw(`CREATE ROLE tomato_api LOGIN PASSWORD '${password}'`)
    .execute(db);
  await sql.raw(grants).execute(db);
  const url = new URL(pg.getConnectionUri());
  url.username = 'tomato_api';
  url.password = password;
  const restricted = openDatabase(url.toString(), log);
  try {
    const session = await createSession(restricted, 600, 4);
    expect(session).not.toBeNull();
    expect(await endSession(restricted, session!.id)).toBe(true);
    const ai = supportConfig({ ...aiEnv, DEMO_SUPPORT_AI_ENABLED: 'true' });
    const reserve = createBudget(restricted, {
      supportAI: ai,
      jwtSecret: Buffer.from(testEnv.JWT_SECRET, 'base64url'),
    });
    expect(
      await reserve({ session: session!.id, address: '203.0.113.9' }),
    ).toBeNull();
    // Nothing in the runtime ever rewrites what was charged.
    await expect(
      sql`UPDATE ai_reservations SET requests = 1`.execute(restricted),
    ).rejects.toThrow(/permission denied/);
    await expect(
      sql`DELETE FROM demo_sessions`.execute(restricted),
    ).rejects.toThrow(/permission denied/);
  } finally {
    await restricted.destroy();
  }
});
