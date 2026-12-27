import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDatabase } from '../../src/db/database.ts';
import { createMigrator, migrateToLatest } from '../../src/db/migrations.ts';
import { processOne } from '../../src/dispatch/process.ts';
import { seedDemoAccounts } from '../../src/identity/demo-accounts.ts';
import { issueToken } from '../../src/identity/auth.ts';
import { roles } from '../../src/identity/model.ts';
import { createLogger } from '../../src/logger.ts';
import {
  admit,
  policies,
  timing,
  type PolicyName,
} from '../../src/rate-limit/policy.ts';
import { consume, removeExpired } from '../../src/rate-limit/store.ts';
import { createSubject } from '../../src/rate-limit/subject.ts';
import { readPressure } from '../../src/surge/evidence.ts';
import { testEnv } from '../support/config.ts';
import { readyOrders, seedDispatch } from '../support/dispatch.ts';
import { withProvider } from '../support/local-provider.ts';
import { sign } from '../support/payment.ts';
import { openTracking, trackingPath } from '../support/sse.ts';
import { postgisImage } from './postgis-image.ts';

type Actor = { id: string; token: string };
type Options = {
  body?: unknown;
  headers?: Record<string, string>;
  base?: string;
};
const log = createLogger('silent');
const near = { lat: 23.02, lng: 72.57 };
const local = '127.0.0.1';
let pg: StartedPostgreSqlContainer;
let db: ReturnType<typeof openDatabase>;
let other: typeof db;
let config: ReturnType<typeof loadConfig>;
let subject: ReturnType<typeof createSubject>;
let a: ReturnType<typeof createApp>;
let b: ReturnType<typeof createApp>;
let bases: string[];
const listen = (app: typeof a) => app.listen({ host: local, port: 0 });

beforeAll(async () => {
  pg = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  config = loadConfig({
    ...testEnv,
    DATABASE_URL: pg.getConnectionUri(),
    ENABLE_EVAL_ENDPOINTS: 'true',
    LOG_LEVEL: 'silent',
    RATE_LIMIT_ENABLED: 'true',
    BATCHING_ENABLED: 'true',
    SURGE_ENABLED: 'true',
  });
  subject = createSubject(config.jwtSecret);
  db = openDatabase(config.databaseUrl, log);
  other = openDatabase(config.databaseUrl, log);
  // Populated Phase 9 database, upgrade, then an idempotent rerun.
  expect(
    (await createMigrator(db).migrateTo('0011_route_tracking')).error,
  ).toBeUndefined();
  await seedDispatch(db, 1);
  const [ready] = await readyOrders(db);
  expect((await migrateToLatest(db)).results).toEqual([
    { migrationName: '0012_rate_limits', direction: 'Up', status: 'Success' },
    { migrationName: '0013_demo_sessions', direction: 'Up', status: 'Success' },
    {
      migrationName: '0014_ai_reservations',
      direction: 'Up',
      status: 'Success',
    },
  ]);
  expect(await migrateToLatest(db)).toEqual({ results: [] });
  expect(await processOne(db, 3000)).toBe('offered');
  expect(
    (await db.selectFrom('orders').select('id').execute()).map((o) => o.id),
  ).toEqual([ready]);
});

beforeEach(async () => {
  await sql`TRUNCATE actors CASCADE; TRUNCATE rate_limits`.execute(db);
  a = createApp(config);
  b = createApp(config);
  bases = await Promise.all([listen(a), listen(b)]);
});

afterEach(async () => {
  await Promise.all([a.close(), b.close()]);
});

afterAll(async () => {
  await Promise.all([db?.destroy(), other?.destroy()]);
  await pg?.stop();
});

let turn = 0;
function send(path: string, actor?: Actor, options: Options = {}) {
  const { body, headers, base = bases[turn++ % 2] } = options;
  return fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(actor ? { authorization: 'Bearer ' + actor.token } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
}

async function provision(riders = 1, restaurants = 1, customers = 2) {
  const response = await send('/api/eval/actors', undefined, {
    body: { riders, restaurants, customers, near, rider_capacity: 2 },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<
    'riders' | 'restaurants' | 'customers',
    Actor[]
  >;
}

// Position the shared state relative to the database clock instead of sleeping.
// Positive seconds leave the subject rejected for that long.
async function setBacklog(name: PolicyName, value: string, seconds: number) {
  const { subject: kind } = policies[name];
  const { horizonUs } = timing(policies[name]);
  await sql`INSERT INTO rate_limits (policy,subject,tat)
    VALUES (${name},${subject(kind, value)},statement_timestamp()+${horizonUs / 1e6 + seconds}::float8*interval '1 second')
    ON CONFLICT (policy,subject) DO UPDATE SET tat=excluded.tat`.execute(db);
}
const exhaust = (name: PolicyName, value: string) =>
  setBacklog(name, value, 30);
const recover = (name: PolicyName, value: string) =>
  setBacklog(name, value, -1);

const rows = async () =>
  (
    await sql<{ policy: string; subject: Buffer; backlog: number }>`
      SELECT policy,subject,extract(epoch FROM tat-statement_timestamp())::float8 AS backlog
      FROM rate_limits ORDER BY policy,subject`.execute(db)
  ).rows;

async function expectLimited(response: Response, name: PolicyName) {
  expect(response.status).toBe(429);
  const wait = response.headers.get('retry-after')!;
  expect(wait).toMatch(/^[1-9][0-9]*$/);
  expect(response.headers.get('cache-control')).toContain('no-store');
  const { burst } = policies[name];
  expect(response.headers.get('ratelimit-policy')).toBe(
    `"${name}";q=${burst};w=${timing(policies[name]).windowUs / 1e6}`,
  );
  expect(response.headers.get('ratelimit')).toMatch(
    new RegExp(`^"${name}";r=0;t=[0-9]+$`),
  );
  expect(await response.json()).toEqual({
    error: {
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Too many requests. Try again later.',
      request_id: response.headers.get('x-request-id'),
    },
  });
  return Number(wait);
}

const ask = (actor: Actor, order_id: string = randomUUID(), base?: string) =>
  send('/api/support/ask', actor, {
    body: { order_id, question: 'Where is my order?' },
    ...(base ? { base } : {}),
  });

async function checkout(
  buyer: Actor,
  store: Actor,
  key: string = randomUUID(),
) {
  const response = await send('/api/orders', buyer, {
    body: { restaurant_id: store.id, total: 100, delivery_location: near },
    headers: { 'idempotency-key': key },
  });
  return { response, order: (await response.clone().json()) as { id: string } };
}

async function pay(order: string) {
  const event = {
    id: randomUUID(),
    type: 'payment.succeeded',
    data: { order_id: order, amount: 100 },
  };
  return send('/api/payments/webhook', undefined, {
    body: event,
    headers: { 'x-signature': sign(Buffer.from(JSON.stringify(event))) },
  });
}

async function move(order: string, actor: Actor, status: string) {
  const response = await send(`/api/orders/${order}/status`, actor, {
    body: { status },
  });
  expect(response.status).toBe(200);
}

it('admits exactly the remaining allowance to 200 racing calls on separate pools', async () => {
  // One per minute, so no allowance recovers during the race.
  const limit = { perMinute: 1, burst: 7 };
  const key = randomBytes(16);
  const results = await Promise.all(
    Array.from({ length: 200 }, (_, i) =>
      consume(i % 2 ? db : other, 'race', key, limit),
    ),
  );
  expect(results.filter((r) => r.allowed)).toHaveLength(7);
  const [row] = await rows();
  expect(row).toMatchObject({ policy: 'race', subject: key });
  expect(row!.backlog).toBeGreaterThan(400);
  expect(row!.backlog).toBeLessThanOrEqual(420);
});

it('agrees with the pure model on both sides of the boundary', async () => {
  const limit = { perMinute: 6, burst: 4 };
  const { horizonUs } = timing(limit);
  for (const offset of [-horizonUs * 2, -horizonUs, -1e6, 1e6, horizonUs]) {
    const key = randomBytes(16);
    const backlog = horizonUs + offset;
    await sql`INSERT INTO rate_limits (policy,subject,tat) VALUES ('model',${key},
      statement_timestamp()+${backlog}::float8*interval '1 microsecond')`.execute(
      db,
    );
    const expected = admit(limit, backlog);
    const actual = await consume(db, 'model', key, limit);
    expect(actual.allowed).toBe(expected !== undefined);
    const drift = (expected ?? backlog) - actual.backlogUs;
    expect(drift).toBeGreaterThanOrEqual(0);
    expect(drift).toBeLessThan(1e6);
  }
});

it('shares one actor allowance across two HTTP servers and leaves other actors alone', async () => {
  const {
    customers: [first, second],
  } = await provision();
  const started = performance.now();
  const responses = await Promise.all(
    Array.from({ length: 40 }, () => ask(first!)),
  );
  const refilled = Math.floor((performance.now() - started) / 6000);
  const admitted = responses.filter((r) => r.status === 404);
  const limited = responses.filter((r) => r.status === 429);
  expect(admitted.length + limited.length).toBe(40);
  expect(admitted.length).toBeGreaterThanOrEqual(10);
  expect(admitted.length).toBeLessThanOrEqual(10 + refilled);
  expect(admitted[0]!.headers.get('ratelimit')).toMatch(/^"support";r=\d;t=/);
  for (const response of limited)
    expect(await expectLimited(response, 'support')).toBeLessThanOrEqual(6);
  // Same address, other actor. Same actor, other policy.
  expect((await ask(second!)).status).toBe(404);
  expect((await send('/api/auth/me', first)).status).toBe(200);
  expect((await rows()).map((r) => r.policy)).toEqual([
    'identity',
    'provision',
    'support',
    'support',
  ]);
});

it('keeps exhaustion across an API restart and recovers after the advised wait', async () => {
  const {
    customers: [buyer],
  } = await provision();
  await exhaust('support', buyer!.id);
  await expectLimited(await ask(buyer!), 'support');
  await a.close();
  a = createApp(config);
  bases[0] = await listen(a);
  const wait = await expectLimited(
    await ask(buyer!, undefined, bases[0]),
    'support',
  );
  // Move the stored state exactly as far as the advised wait would.
  await sql`UPDATE rate_limits SET tat=tat-${wait}::int*interval '1 second' WHERE policy='support'`.execute(
    db,
  );
  expect((await ask(buyer!)).status).toBe(404);
  await expectLimited(await ask(buyer!), 'support');
});

it('charges the verified actor and never an identity supplied by the request', async () => {
  const {
    riders: [rider, victim],
  } = await provision(2);
  const path = (r: Actor) => `/api/riders/${r.id}/offers`;
  await exhaust('offer_read', rider!.id);
  await expectLimited(
    await send(path(victim!), rider, {
      headers: { 'x-actor-id': victim!.id },
    }),
    'offer_read',
  );
  expect((await send(path(victim!), victim)).status).toBe(200);
  const before = await rows();
  for (const token of ['', 'invalid', rider!.token + 'x'])
    expect((await send(path(rider!), { id: '', token })).status).toBe(401);
  expect(await rows()).toHaveLength(before.length);
});

it('ignores forwarded addresses from direct clients', async () => {
  const attempt = (forwarded: string, base?: string) =>
    send('/api/auth/login', undefined, {
      body: { login: 'x' },
      headers: { 'x-forwarded-for': forwarded, 'x-real-ip': forwarded },
      ...(base ? { base } : {}),
    });
  for (let i = 0; i < 10; i++)
    expect((await attempt('203.0.113.' + i)).status).toBe(400);
  await expectLimited(await attempt('203.0.113.99'), 'login');

  const proxied = createApp({ ...config, trustedProxies: [local] });
  try {
    const base = await listen(proxied);
    expect((await attempt('203.0.113.1', base)).status).toBe(400);
    await exhaust('login', '203.0.113.1');
    // The rightmost entry comes from the proxy. A prepended one is untrusted.
    for (const value of [
      '203.0.113.1',
      '6.6.6.6, 203.0.113.1',
      '::ffff:203.0.113.1',
    ])
      await expectLimited(await attempt(value, base), 'login');
    expect((await attempt('203.0.113.2', base)).status).toBe(400);
    // A malformed value falls back to the exhausted socket address.
    await expectLimited(await attempt('garbage', base), 'login');
  } finally {
    await proxied.close();
  }
});

it('limits password attempts across instances without revealing accounts', async () => {
  const passwords = Object.fromEntries(
    roles.map((role) => [
      `DEMO_${role}_PASSWORD`,
      randomBytes(24).toString('hex'),
    ]),
  );
  await seedDemoAccounts(db, passwords);
  const login = (name: string, password: string) =>
    send('/api/auth/login', undefined, { body: { login: name, password } });
  for (let i = 0; i < 10; i++)
    expect(
      (await login(i % 2 ? 'demo-admin' : 'nobody', 'wrong-password')).status,
    ).toBe(401);
  const correct = passwords.DEMO_ADMIN_PASSWORD!;
  for (const [name, password] of [
    ['demo-admin', correct],
    ['nobody', 'wrong-password'],
  ] as const)
    await expectLimited(await login(name, password), 'login');
  // Never a permanent lockout.
  await recover('login', local);
  expect((await login('demo-admin', correct)).status).toBe(200);
  const stored = JSON.stringify(await rows());
  expect(stored).not.toContain(local);
});

it('creates nothing for a rejected checkout and honours the same key later', async () => {
  const {
    customers: [buyer],
    restaurants: [store],
  } = await provision();
  const counts = async () =>
    (
      await sql`SELECT (SELECT count(*)::int FROM orders) AS orders,
        (SELECT count(*)::int FROM order_creation_keys) AS keys,
        (SELECT count(*)::int FROM order_events) AS events`.execute(db)
    ).rows[0];
  const key = randomUUID();
  await exhaust('order_create', buyer!.id);
  await expectLimited(
    (await checkout(buyer!, store!, key)).response,
    'order_create',
  );
  expect(await counts()).toEqual({ orders: 0, keys: 0, events: 0 });
  await recover('order_create', buyer!.id);
  const { response, order } = await checkout(buyer!, store!, key);
  expect(response.status).toBe(201);
  // A replay costs one request and an exhausted replay changes nothing.
  await expectLimited(
    (await checkout(buyer!, store!, key)).response,
    'order_create',
  );
  await recover('order_create', buyer!.id);
  const replay = await checkout(buyer!, store!, key);
  expect(replay.response.status).toBe(200);
  expect(replay.order).toEqual(order);
  expect(await counts()).toEqual({ orders: 1, keys: 1, events: 1 });
});

it('admits 100 simultaneous retries of one checkout', async () => {
  const {
    customers: [buyer],
    restaurants: [store],
  } = await provision();
  const key = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 100 }, () => checkout(buyer!, store!, key)),
  );
  expect(new Set(results.map((r) => r.order.id)).size).toBe(1);
  expect(results.filter((r) => r.response.status === 201)).toHaveLength(1);
  expect(results.filter((r) => r.response.status === 200)).toHaveLength(99);
});

it('keeps signed payments outside every bucket', async () => {
  const {
    customers: [buyer],
    restaurants: [store],
  } = await provision();
  const { order } = await checkout(buyer!, store!);
  for (const name of ['login', 'provision'] as const)
    await exhaust(name, local);
  const before = (await rows()).length;
  const invalid = await Promise.all(
    Array.from({ length: 60 }, () =>
      send('/api/payments/webhook', undefined, {
        body: { id: randomUUID() },
        headers: { 'x-signature': 't=1,v1=' + '0'.repeat(64) },
      }),
    ),
  );
  expect(invalid.every((r) => r.status === 401)).toBe(true);
  const paid = await pay(order.id);
  expect(paid.status).toBe(200);
  expect(paid.headers.get('ratelimit')).toBeNull();
  expect(await rows()).toHaveLength(before);
  expect(
    await db.selectFrom('payment_events').selectAll().execute(),
  ).toHaveLength(1);
});

it('provisions 410 actors and serves each one from a single address', async () => {
  const { riders, restaurants, customers } = await provision(100, 10, 300);
  const actors = [...riders, ...restaurants, ...customers];
  for (let i = 0; i < actors.length; i += 41)
    for (const response of await Promise.all(
      actors.slice(i, i + 41).map((actor) => send('/api/auth/me', actor)),
    ))
      expect(response.status).toBe(200);
  // One rider out of allowance changes nothing for the other 99.
  await exhaust('location', riders[0]!.id);
  const pings = await Promise.all(
    riders.map((rider) =>
      send(`/api/riders/${rider.id}/location`, rider, { body: near }),
    ),
  );
  await expectLimited(pings[0]!, 'location');
  expect(pings.slice(1).every((r) => r.status === 200)).toBe(true);
  expect(
    await db.selectFrom('rider_locations').select('rider_id').execute(),
  ).toHaveLength(99);
  expect((await rows()).filter((r) => r.policy === 'location')).toHaveLength(
    100,
  );
});

it('delivers a shared batch with batching, surge and limits enabled', async () => {
  const {
    riders: [rider],
    restaurants: [store],
    customers,
  } = await provision();
  const path = `/api/riders/${rider!.id}`;
  await send(path + '/location', rider, { body: near });
  for (const buyer of customers) {
    const { order } = await checkout(buyer, store!);
    expect((await pay(order.id)).status).toBe(200);
    await move(order.id, store!, 'ACCEPTED');
    await move(order.id, store!, 'READY');
    expect(
      await processOne(db, 3000, config.dispatch.batching, undefined, {
        snapshot: await readPressure(db),
        observe: () => {},
      }),
    ).toBe('offered');
  }
  const deadlines = async () =>
    (
      await sql<{ offer_id: string; state: string; exact: boolean }>`
        SELECT offer_id,state,expires_at,expires_at-created_at=interval '30 seconds' AS exact
        FROM dispatch_offers ORDER BY offer_id`.execute(db)
    ).rows;
  const { offers } = (await (await send(path + '/offers', rider)).json()) as {
    offers: { offer_id: string; order_id: string }[];
  };
  expect(offers).toHaveLength(2);
  const before = await deadlines();
  await exhaust('offer_accept', rider!.id);
  await expectLimited(
    await send(`${path}/offers/${offers[0]!.offer_id}/accept`, rider, {
      body: {},
    }),
    'offer_accept',
  );
  expect(await deadlines()).toEqual(before);
  expect(before.every((offer) => offer.exact)).toBe(true);
  await sql`DELETE FROM rate_limits`.execute(db);
  for (const { offer_id } of offers)
    expect(
      (await send(`${path}/offers/${offer_id}/accept`, rider, { body: {} }))
        .status,
    ).toBe(200);
  expect(await (await send(path + '/route', rider)).json()).toMatchObject({
    state: 'ACTIVE',
    intelligent_batch: true,
  });
  for (const status of ['PICKED_UP', 'DELIVERED'])
    for (const { order_id } of offers) await move(order_id, rider!, status);
  expect((await readPressure(db)).unique_available_slots).toBe(2);
});

it('limits stream admission but never an open stream', async () => {
  const {
    customers: [buyer],
    restaurants: [store],
  } = await provision();
  const { order } = await checkout(buyer!, store!);
  const stream = await openTracking(bases[0]!, order.id, buyer!.token);
  try {
    const snapshot = await stream.next();
    expect(snapshot?.event).toBe('snapshot');
    await exhaust('tracking', buyer!.id);
    await exhaust('order_read', buyer!.id);
    const state = (await rows()).find((r) => r.policy === 'tracking')!;
    await expectLimited(await send(trackingPath(order.id), buyer), 'tracking');
    // Frames keep arriving and spend nothing.
    expect((await pay(order.id)).status).toBe(200);
    let frame = await stream.next();
    while (frame?.event !== 'payment') frame = await stream.next();
    const after = (await rows()).find((r) => r.policy === 'tracking')!;
    expect(after.backlog).toBeLessThanOrEqual(state.backlog);
    await recover('tracking', buyer!.id);
    await move(order.id, store!, 'ACCEPTED');
    const resumed = await openTracking(
      bases[1]!,
      order.id,
      buyer!.token,
      snapshot!.id,
    );
    expect(await resumed.next()).toMatchObject({
      event: 'status',
      data: { status: 'ACCEPTED' },
    });
    resumed.close();
  } finally {
    stream.close();
  }
});

it('never calls the inference provider for a rejected question', async () => {
  const {
    customers: [buyer],
    restaurants: [store],
  } = await provision();
  const { order } = await checkout(buyer!, store!);
  await withProvider(config, async ({ base, bodies, traces }) => {
    await exhaust('support', buyer!.id);
    await expectLimited(await ask(buyer!, order.id, base), 'support');
    expect([bodies, traces]).toEqual([[], []]);
    await recover('support', buyer!.id);
    expect((await ask(buyer!, order.id, base)).status).toBe(200);
    expect(bodies).toHaveLength(2);
  });
});

it('separates an unavailable store from an exhausted allowance', async () => {
  const {
    riders: [rider],
    customers: [buyer],
    restaurants: [store],
  } = await provision();
  await sql`ALTER TABLE rate_limits RENAME TO rate_limits_hidden`.execute(db);
  try {
    for (const response of [
      await ask(buyer!),
      await send('/api/auth/login', undefined, { body: { login: 'x' } }),
      await send('/api/eval/actors', undefined, { body: {} }),
    ]) {
      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(response.headers.get('ratelimit')).toBeNull();
      const body = await response.text();
      expect(JSON.parse(body)).toMatchObject({
        error: { code: 'RATE_LIMIT_UNAVAILABLE' },
      });
      expect(body).not.toContain('rate_limits');
    }
    // Ordinary work continues, still authenticated.
    const { response } = await checkout(buyer!, store!);
    expect(response.status).toBe(201);
    expect(response.headers.get('ratelimit')).toBeNull();
    const path = `/api/riders/${rider!.id}/location`;
    expect((await send(path, rider, { body: near })).status).toBe(200);
    expect((await send(path, undefined, { body: near })).status).toBe(401);
    expect((await send(path, buyer, { body: near })).status).toBe(403);
    for (const probe of ['/health', '/ready'])
      expect((await send(probe)).status).toBe(200);
  } finally {
    await sql`ALTER TABLE rate_limits_hidden RENAME TO rate_limits`.execute(db);
  }
  const recovered = await ask(buyer!);
  expect(recovered.status).toBe(404);
  expect(recovered.headers.get('ratelimit')).toContain('r=9');
});

it('removes only expired rows in bounded batches during concurrent use', async () => {
  const limit = { perMinute: 60, burst: 5 };
  const seed = (count: number, age: string) =>
    sql`INSERT INTO rate_limits (policy,subject,tat)
      SELECT 'old',decode(md5(${age}||i),'hex'),statement_timestamp()-${age}::interval FROM generate_series(1,${count}::int) i`.execute(
      db,
    );
  await seed(1500, '3 hours');
  await seed(5, '1 second');
  const count = async () => (await rows()).length;
  const reused = (await rows()).slice(0, 1)[0]!.subject;
  // Another process is reusing an expired subject when cleanup arrives.
  await db.transaction().execute(async (tx) => {
    expect(await consume(tx, 'old', reused, limit)).toMatchObject({
      allowed: true,
    });
    expect(await removeExpired(other)).toBe(1000);
  });
  const removed = await Promise.all([
    removeExpired(db),
    removeExpired(other),
    ...Array.from({ length: 20 }, () =>
      consume(db, 'live', reused, { perMinute: 1, burst: 5 }).then(() => 0),
    ),
  ]);
  expect(1000 + removed.reduce((sum, n) => sum + n, 0)).toBeLessThanOrEqual(
    1505,
  );
  while (await removeExpired(db));
  const kept = await rows();
  expect(kept.find((r) => r.policy === 'live')!.backlog).toBeGreaterThan(200);
  // The reused row survived with its charge. Recent rows are not yet due.
  expect(
    kept.filter((r) => r.policy === 'old' && r.subject.equals(reused)),
  ).toHaveLength(1);
  expect(await count()).toBeLessThanOrEqual(7);
  expect(await count()).toBeGreaterThanOrEqual(2);
});

it('sweeps on a timer, resumes after restart and leaves nothing running', async () => {
  const old = () =>
    sql`INSERT INTO rate_limits (policy,subject,tat) VALUES ('old',${randomBytes(16)},statement_timestamp()-interval '3 hours')`.execute(
      db,
    );
  for (let i = 0; i < 2; i++) {
    await old();
    const app = createApp({
      ...config,
      rateLimit: { enabled: true, cleanupMs: 20 },
    });
    try {
      await app.ready();
      await expect.poll(rows, { timeout: 5000 }).toEqual([]);
    } finally {
      await app.close();
    }
  }
});

it('stores one row per subject and logs aggregates without identities', async () => {
  const lines: string[] = [];
  const app = createApp(config, {
    logger: createLogger('info', { write: (line) => lines.push(line) }),
  });
  const {
    customers: [buyer],
  } = await provision();
  try {
    const base = await listen(app);
    for (let i = 0; i < 12; i++) await ask(buyer!, undefined, base);
  } finally {
    await app.close();
  }
  expect((await rows()).filter((r) => r.policy === 'support')).toHaveLength(1);
  const summary = lines
    .map((line) => JSON.parse(line) as { rateLimit?: object })
    .find((line) => line.rateLimit);
  expect(summary?.rateLimit).toMatchObject({
    version: 'gcra-v1',
    policies: { support: { allowed: 10, rejected: 2, unavailable: 0 } },
  });
  // Fastify logs its own bind address once. Client addresses never appear.
  const text = lines
    .filter((line) => !line.includes('Server listening'))
    .join('');
  for (const secret of [buyer!.id, buyer!.token, local])
    expect(text).not.toContain(secret);
});

it('runs under exactly the grants applied by the release script', async () => {
  const release = readFileSync('ops/release', 'utf8').replaceAll('\r\n', '\n');
  const [, grants = '', rest = ''] =
    /<<'SQL'\n([\s\S]*?)\nSQL\n([\s\S]*)$/.exec(release) ?? [];
  expect(rest).not.toContain('GRANT');
  const key = randomBytes(16);
  await db.transaction().execute(async (tx) => {
    await sql`CREATE ROLE tomato_api NOLOGIN`.execute(tx);
    await sql.raw(grants).execute(tx);
    await sql`SET LOCAL ROLE tomato_api`.execute(tx);
    const limit = { perMinute: 1, burst: 1 };
    expect((await consume(tx, 'grant', key, limit)).allowed).toBe(true);
    expect((await consume(tx, 'grant', key, limit)).allowed).toBe(false);
    expect(await removeExpired(tx)).toBe(0);
    const { rows: privileges } = await sql`
      SELECT has_table_privilege('rate_limits','TRUNCATE') AS truncate,
        has_table_privilege('orders','DELETE') AS delete_orders,
        has_table_privilege('rider_routes','SELECT,INSERT,UPDATE') AS routes,
        has_schema_privilege('public','CREATE') AS create`.execute(tx);
    expect(privileges).toEqual([
      { truncate: false, delete_orders: false, routes: true, create: false },
    ]);
  });
});

it('keeps the previous behaviour and touches no state when disabled', async () => {
  const app = createApp({
    ...config,
    rateLimit: { enabled: false, cleanupMs: 60_000 },
  });
  const {
    customers: [buyer],
  } = await provision();
  await exhaust('identity', buyer!.id);
  await exhaust('login', local);
  const before = await rows();
  try {
    const base = await listen(app);
    const me = await send('/api/auth/me', buyer, { base });
    expect(me.status).toBe(200);
    expect(me.headers.get('ratelimit')).toBeNull();
    const attempt = () =>
      send('/api/auth/login', undefined, { body: { login: 'x' }, base });
    for (let i = 0; i < 10; i++) expect((await attempt()).status).toBe(400);
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({
      error: { code: 'TOO_MANY_REQUESTS' },
    });
  } finally {
    await app.close();
  }
  expect(await rows()).toHaveLength(before.length);
});

it('documents the rejection on every limited route', async () => {
  const { paths } = (await (await send('/docs/json')).json()) as {
    paths: Record<
      string,
      Record<string, { responses: Record<string, { headers?: object }> }>
    >;
  };
  const open = ['/api/demo', '/api/payments/webhook', '/health', '/ready'];
  for (const [path, methods] of Object.entries(paths))
    for (const { responses } of Object.values(methods))
      if (open.includes(path)) expect(responses[429]).toBeUndefined();
      else
        expect(Object.keys(responses[429]?.headers ?? {})).toContain(
          'Retry-After',
        );
  const token = issueToken(a.jwt, { id: randomUUID(), role: 'ADMIN' });
  expect((await send('/api/admin/surge', { id: '', token })).status).toBe(401);
});
