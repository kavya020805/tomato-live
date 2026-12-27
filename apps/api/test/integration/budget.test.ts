import { randomUUID } from 'node:crypto';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { loadConfig, supportConfig } from '../../src/config.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrateToLatest } from '../../src/db/migrations.ts';
import { createLogger } from '../../src/logger.ts';
import { createBudget } from '../../src/support/budget.ts';
import { testEnv } from '../support/config.ts';
import { withProvider } from '../support/local-provider.ts';
import { aiEnv } from '../support/provider.ts';
import { postgisImage } from './postgis-image.ts';

const demoAi = { DEMO_SUPPORT_AI_ENABLED: 'true' };
const jwtSecret = Buffer.from(testEnv.JWT_SECRET, 'base64url');
const log = createLogger('silent');
let pg: StartedPostgreSqlContainer;
let db: ReturnType<typeof openDatabase>;
let other: ReturnType<typeof openDatabase>;

beforeAll(async () => {
  pg = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  db = openDatabase(pg.getConnectionUri(), log);
  other = openDatabase(pg.getConnectionUri(), log);
  expect((await migrateToLatest(db)).error).toBeUndefined();
});
afterAll(async () => {
  await Promise.all([db?.destroy(), other?.destroy()]);
  await pg?.stop();
});
beforeEach(() =>
  sql`TRUNCATE ai_reservations; TRUNCATE actors, demo_sessions CASCADE`.execute(
    db,
  ),
);

const budget = (ai: NodeJS.ProcessEnv = {}, database = db) =>
  createBudget(database, {
    supportAI: supportConfig({ ...aiEnv, ...demoAi, ...ai }),
    jwtSecret,
  });
const caller = (address = '203.0.113.9', session: string = randomUUID()) => ({
  session,
  address,
});
const rows = () =>
  db.selectFrom('ai_reservations').selectAll().orderBy('id').execute();
const age = (interval: string) =>
  sql`UPDATE ai_reservations SET reserved_at = reserved_at - ${interval}::interval`.execute(
    db,
  );

it('limits one demonstration, also after a restart and on another API', async () => {
  const one = caller();
  expect(await budget()(one)).toBeNull();
  expect(await budget({}, other)(one)).toBeNull();
  expect(await budget()(one)).toBe('demo_session');
  expect(await budget({}, other)({ ...one, address: '198.51.100.1' })).toBe(
    'demo_session',
  );
  expect(await budget()(caller())).toBeNull();
});

it('limits one address over any number of new demonstrations for an hour', async () => {
  const reserve = budget();
  for (let i = 0; i < 5; i++) expect(await reserve(caller())).toBeNull();
  expect(await reserve(caller())).toBe('demo_address');
  expect(await reserve(caller('198.51.100.1'))).toBeNull();
  await age('61 minutes');
  expect(await reserve(caller())).toBeNull();
});

it('limits all demonstrations in a day and leaves ordinary customers alone', async () => {
  const reserve = budget({ DEMO_SUPPORT_AI_PER_DAY: '3' });
  for (let i = 0; i < 3; i++)
    expect(await reserve(caller(`198.51.100.${i}`))).toBeNull();
  expect(await reserve(caller())).toBe('demo_day');
  expect(await reserve()).toBeNull();
  await age('1 day');
  expect(await reserve(caller())).toBeNull();
});

it('keeps the reserved requests for ordinary customers and stops them at the total', async () => {
  const reserve = budget({
    SUPPORT_AI_DAILY_REQUESTS: '8',
    SUPPORT_AI_RESERVED_REQUESTS: '4',
  });
  expect(await reserve(caller())).toBeNull();
  expect(await reserve(caller())).toBeNull();
  expect(await reserve(caller())).toBe('provider');
  expect(await reserve()).toBeNull();
  expect(await reserve()).toBeNull();
  expect(await reserve()).toBe('provider');
});

it('admits exactly the limit when two APIs race', async () => {
  const pair = [budget(), budget({}, other)];
  const one = caller();
  const session = await Promise.all(
    Array.from({ length: 30 }, (_, i) => pair[i % 2]!(one)),
  );
  expect(session.filter((limit) => limit === null)).toHaveLength(2);
  const address = await Promise.all(
    Array.from({ length: 30 }, (_, i) => pair[i % 2]!(caller('192.0.2.1'))),
  );
  expect(address.filter((limit) => limit === null)).toHaveLength(5);
  const small = { SUPPORT_AI_DAILY_REQUESTS: '24' };
  const reserved = { ...small, SUPPORT_AI_RESERVED_REQUESTS: '0' };
  const total = [budget(reserved), budget(reserved, other)];
  // Fourteen of 24 requests are gone, so five more questions fit.
  const everyone = await Promise.all(
    Array.from({ length: 30 }, (_, i) => total[i % 2]!()),
  );
  expect(everyone.filter((limit) => limit === null)).toHaveLength(5);
  expect(await rows()).toHaveLength(12);
});

it('stores keyed digests only and forgets them after two days', async () => {
  const one = caller();
  await budget()(one);
  await budget()();
  const [demo, ordinary] = await rows();
  expect(demo).toMatchObject({ requests: 2 });
  expect(demo!.demo_session).toHaveLength(16);
  expect(ordinary).toMatchObject({ demo_session: null, demo_address: null });
  const { rows: raw } = await sql<{
    text: string;
  }>`SELECT ai_reservations::text AS text FROM ai_reservations`.execute(db);
  for (const { text } of raw) {
    expect(text).not.toContain(one.address);
    expect(text).not.toContain(Buffer.from(one.address).toString('hex'));
    expect(text).not.toContain(one.session.replaceAll('-', ''));
  }
  await age('49 hours');
  await budget()();
  expect(await rows()).toHaveLength(1);
});

it('admits nothing when the budget cannot be checked', async () => {
  const lost = openDatabase('postgresql://x@127.0.0.1:1/none', log);
  await expect(budget({}, lost)()).rejects.toThrow();
  await lost.destroy();
  await sql`ALTER TABLE ai_reservations RENAME TO ai_hidden`.execute(db);
  try {
    await expect(budget()(caller())).rejects.toThrow();
  } finally {
    await sql`ALTER TABLE ai_hidden RENAME TO ai_reservations`.execute(db);
  }
});

type Actor = { id: string; token: string };
type Demo = { customer: Actor; restaurant: Actor };

function client(base: string) {
  const send = async (path: string, actor?: Actor, body?: object) => {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(actor ? { authorization: 'Bearer ' + actor.token } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
        'idempotency-key': randomUUID(),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  return {
    send,
    demo: async () =>
      (await send('/api/demo/sessions', undefined, {})).body as Demo,
    evaluator: async (): Promise<Demo> => {
      const { body } = await send('/api/eval/actors', undefined, {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 23.0337, lng: 72.5569 },
        rider_capacity: 2,
      });
      return { customer: body.customers[0], restaurant: body.restaurants[0] };
    },
    order: async ({ customer, restaurant }: Demo) =>
      (
        await send('/api/orders', customer, {
          restaurant_id: restaurant.id,
          total: 100,
        })
      ).body.id as string,
    ask: (actor: Actor, order_id: string, question = 'Where is my order?') =>
      send('/api/support/ask', actor, { order_id, question }),
  };
}
const serverConfig = () =>
  loadConfig({
    ...testEnv,
    DATABASE_URL: pg.getConnectionUri(),
    ENABLE_EVAL_ENDPOINTS: 'true',
    DEMO_ENABLED: 'true',
  });

it('assists a demonstration up to its limit and answers from rules after it', async () => {
  await withProvider(
    serverConfig(),
    async ({ base, bodies, traces }) => {
      const api = client(base);
      expect((await api.send('/api/demo')).body).toMatchObject({
        features: { support_ai: true },
        support_ai_questions: 2,
      });
      const mine = await api.demo();
      const theirs = await api.demo();
      const order = await api.order(mine);
      // A foreign order is refused before any budget or provider is involved.
      expect((await api.ask(theirs.customer, order)).status).toBe(404);
      expect(await rows()).toHaveLength(0);

      const modes: string[] = [];
      for (let i = 0; i < 3; i++) {
        const { status, body } = await api.ask(mine.customer, order);
        expect(status).toBe(200);
        expect(body.tools_used.length).toBeGreaterThan(0);
        modes.push(body.mode);
      }
      expect(modes).toEqual(['AI_ASSISTED', 'AI_ASSISTED', 'DETERMINISTIC']);
      expect(bodies).toHaveLength(4);
      for (const body of bodies) {
        expect(body).not.toContain(order);
        expect(body).not.toContain(mine.customer.id);
      }
      expect(traces.at(-1)).toMatchObject({
        demo: true,
        outcome: 'exhausted',
        limit: 'demo_session',
        requests: 0,
      });
      // A new demonstration gets the rest of this address, and no more.
      for (let round = 0; round < 2; round++) {
        const next = await api.demo();
        const id = await api.order(next);
        for (let i = 0; i < 2; i++) await api.ask(next.customer, id);
      }
      expect(bodies).toHaveLength(10);
      expect(traces.at(-1)).toMatchObject({ limit: 'demo_address' });

      // The evaluator still has hosted support, and the order still works.
      const real = await api.evaluator();
      const paid = await api.order(real);
      expect((await api.ask(real.customer, paid)).body.mode).toBe(
        'AI_ASSISTED',
      );
      expect(
        (await api.send(`/api/demo/orders/${order}/payment`, mine.customer, {}))
          .status,
      ).toBe(200);
    },
    demoAi,
  );
});

it('charges a failed provider call and never calls the answer assisted', async () => {
  await withProvider(
    serverConfig(),
    async ({ base, bodies, traces, fixture }) => {
      const api = client(base);
      const demo = await api.demo();
      const order = await api.order(demo);
      fixture.status = 503;
      const { status, body } = await api.ask(demo.customer, order);
      expect(status).toBe(200);
      expect(body.mode).toBe('DETERMINISTIC');
      expect(JSON.stringify(body)).not.toContain('private failure');
      expect(bodies).toHaveLength(1);
      expect(traces).toMatchObject([{ outcome: 'unavailable', requests: 1 }]);
      expect(await rows()).toMatchObject([{ requests: 2 }]);
    },
    demoAi,
  );
});

it('answers from rules when the budget table is out of reach', async () => {
  await withProvider(
    serverConfig(),
    async ({ base, bodies, traces }) => {
      const api = client(base);
      const demo = await api.demo();
      const real = await api.evaluator();
      const orders = [await api.order(demo), await api.order(real)];
      await sql`ALTER TABLE ai_reservations RENAME TO ai_hidden`.execute(db);
      try {
        for (const [i, { customer }] of [demo, real].entries()) {
          const { status, body } = await api.ask(customer, orders[i]!);
          expect([status, body.mode]).toEqual([200, 'DETERMINISTIC']);
        }
      } finally {
        await sql`ALTER TABLE ai_hidden RENAME TO ai_reservations`.execute(db);
      }
      expect(bodies).toHaveLength(0);
      expect(traces.map((t) => t.outcome)).toEqual([
        'unverified',
        'unverified',
      ]);
    },
    demoAi,
  );
});

it('holds no database session while the provider works', async () => {
  await withProvider(
    serverConfig(),
    async ({ base, fixture }) => {
      const api = client(base);
      const demo = await api.demo();
      const order = await api.order(demo);
      let open: number | undefined;
      fixture.beforePlan = async () => {
        const { rows: sessions } = await sql<{
          count: number;
        }>`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()
            AND state LIKE 'idle in transaction%'`.execute(db);
        open = sessions[0]!.count;
        // The reservation is already durable at this point.
        expect(await rows()).toHaveLength(1);
      };
      expect((await api.ask(demo.customer, order)).body.mode).toBe(
        'AI_ASSISTED',
      );
      expect(open).toBe(0);
    },
    demoAi,
  );
});
