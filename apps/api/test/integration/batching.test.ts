import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { defaults } from '../../src/batching/planner.ts';
import { assess, advance } from '../../src/batching/service.ts';
import { guidance } from '../../src/batching/routes.ts';
import { loadConfig } from '../../src/config.ts';
import { openDatabase } from '../../src/db/database.ts';
import { createMigrator, migrateToLatest } from '../../src/db/migrations.ts';
import { processOne } from '../../src/dispatch/process.ts';
import { issueToken } from '../../src/identity/auth.ts';
import { createLogger } from '../../src/logger.ts';
import { testEnv } from '../support/config.ts';
import { readyOrders, seedDispatch } from '../support/dispatch.ts';
import { postgisImage } from './postgis-image.ts';

let pg: StartedPostgreSqlContainer,
  db: ReturnType<typeof openDatabase>,
  other: ReturnType<typeof openDatabase>;
const logger = createLogger('silent');
function api(enabled = true, url = pg.getConnectionUri()) {
  return createApp(
    loadConfig({
      ...testEnv,
      DATABASE_URL: url,
      LOG_LEVEL: 'silent',
      BATCHING_ENABLED: String(enabled),
    }),
  );
}
let a: ReturnType<typeof api>, b: ReturnType<typeof api>;
beforeAll(async () => {
  pg = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  db = openDatabase(pg.getConnectionUri(), logger);
  other = openDatabase(pg.getConnectionUri(), logger);
  expect(
    (await createMigrator(db).migrateTo('0009_eta')).error,
  ).toBeUndefined();
  await seedDispatch(db, 1);
  await readyOrders(db);
  expect(await processOne(db, 3000)).toBe('offered');
  a = api();
  b = api();
  await Promise.all([a.ready(), b.ready()]);
  const old = (await offers())[0]!;
  expect((await accept(old)).statusCode).toBe(200);
  expect((await migrateToLatest(db)).results).toEqual([
    { migrationName: '0010_batching', direction: 'Up', status: 'Success' },
  ]);
  expect(await migrateToLatest(db)).toEqual({ results: [] });
  expect(await routes()).toEqual([]);
  expect((await status(old, 'PICKED_UP')).statusCode).toBe(200);
  expect((await status(old, 'DELIVERED')).statusCode).toBe(200);
});
afterAll(async () => {
  try {
    await Promise.all([
      a?.close(),
      b?.close(),
      db?.destroy(),
      other?.destroy(),
    ]);
  } finally {
    await pg?.stop();
  }
});
beforeEach(async () => {
  await sql`TRUNCATE actors CASCADE`.execute(db);
});
type Offer = {
  order_id: string;
  offer_id: string;
  rider_id: string;
  state: string;
  slot_limit: number | null;
};
const offers = async () =>
  (
    await sql<Offer>`SELECT * FROM dispatch_offers ORDER BY created_at,offer_id`.execute(
      db,
    )
  ).rows;
const routes = () =>
  db.selectFrom('rider_routes').selectAll().orderBy('created_at').execute();
const auth = (id: string, role: 'RIDER' | 'ADMIN' | 'CUSTOMER' = 'RIDER') => ({
  authorization: 'Bearer ' + issueToken(a.jwt, { id, role }),
});
const route = (
  id: string,
  headers: Record<string, string> = auth(id),
  app = b,
) => app.inject({ url: '/api/riders/' + id + '/route', headers });
const accept = (o: Offer, app = a) =>
  app.inject({
    method: 'POST',
    url: '/api/riders/' + o.rider_id + '/offers/' + o.offer_id + '/accept',
    headers: auth(o.rider_id),
  });
const status = (o: Offer, target: string, app = b, admin?: string) =>
  app.inject({
    method: 'POST',
    url: '/api/orders/' + o.order_id + '/status',
    headers: admin ? auth(admin, 'ADMIN') : auth(o.rider_id),
    payload: { status: target, ...(admin ? { reason: 'Closed' } : {}) },
  });
const tick = (pool = db) => processOne(pool, 3000, defaults);
async function setup(capacity = 2, count = 2, riders = 1) {
  const people = await seedDispatch(db, riders, capacity);
  await readyOrders(db, count);
  for (let i = 0; i < count; i++) expect(await tick()).toBe('offered');
  const rows = await offers();
  return { ...people, first: rows[0]!, second: rows[1]!, rows };
}
async function pair() {
  const setupResult = await setup();
  expect((await accept(setupResult.first)).statusCode).toBe(200);
  expect((await accept(setupResult.second, b)).statusCode).toBe(200);
  expect(await routes()).toHaveLength(1);
  return setupResult;
}

it('keeps pending reservations private and capacity one occupied', async () => {
  const { first } = await setup(1, 1);
  await readyOrders(db);
  expect(await tick(other)).toBe('unavailable');
  expect((await route(first.rider_id)).json()).toMatchObject({
    state: 'NONE',
    order_ids: [],
    stops: [],
    route_id: null,
  });
  expect((await accept(first)).statusCode).toBe(200);
  expect((await offers()).length).toBe(1);
  expect(await routes()).toEqual([]);
});

it.each([false, true])(
  'forms once in either acceptance order, reverse %s',
  async (reverse) => {
    const { first, second } = await setup();
    const [existing, candidate] = reverse ? [second, first] : [first, second];
    expect((await accept(existing)).statusCode).toBe(200);
    expect((await route(first.rider_id)).json()).toMatchObject({
      state: 'INDEPENDENT',
      order_ids: [existing.order_id],
      stops: [],
    });
    expect((await accept(candidate, b)).statusCode).toBe(200);
    const [saved] = await routes();
    expect(saved).toMatchObject({
      state: 'ACTIVE',
      version: 1,
      order_a: existing.order_id,
      order_b: candidate.order_id,
    });
    expect((await accept(candidate)).statusCode).toBe(200);
    expect(await routes()).toEqual([saved]);
    const res = await route(first.rider_id);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toMatchObject({
      state: 'ACTIVE',
      route_id: saved!.id,
      intelligent_batch: true,
      version: 1,
      stops: [
        { type: 'PICKUP' },
        { type: 'PICKUP' },
        { type: 'DELIVERY' },
        { type: 'DELIVERY' },
      ],
    });
    expect(res.json().next_stop).toEqual(res.json().stops[0]);
    expect(await offers()).toMatchObject([
      { state: 'ACCEPTED' },
      { state: 'ACCEPTED' },
    ]);
  },
);

it('previews only the nearest eligible rider, revalidates and falls back if the rider moves', async () => {
  const { first } = await setup(2, 1, 2);
  expect((await accept(first)).statusCode).toBe(200);
  await readyOrders(db);
  const previews: unknown[] = [];
  expect(
    await processOne(other, 3000, defaults, (event) => previews.push(event)),
  ).toBe('offered');
  expect(previews).toMatchObject([
    { event: 'opportunity', reason: 'COMPATIBLE' },
  ]);
  const second = (await offers())[1]!;
  expect(second.rider_id).toEqual(first.rider_id);
  expect(await routes()).toEqual([]);
  await sql`UPDATE rider_locations SET position=ST_Project(position,2000,pi()),received_at=clock_timestamp() WHERE rider_id=${first.rider_id}`.execute(
    db,
  );
  expect((await status(first, 'PICKED_UP')).statusCode).toBe(200);
  expect((await accept(second)).statusCode).toBe(200);
  expect(await routes()).toEqual([]);
});

it('assigns opposite directions independently and leaves the third queued', async () => {
  const { first, second } = await setup();
  await sql`UPDATE orders SET delivery_location=ST_Project(pickup_location,10000,pi()) WHERE id=${second.order_id}`.execute(
    db,
  );
  for (const offer of [first, second])
    expect((await accept(offer)).statusCode).toBe(200);
  await readyOrders(db);
  expect(await tick()).toBe('unavailable');
  expect(await routes()).toEqual([]);
  expect((await route(first.rider_id)).json()).toMatchObject({
    state: 'INDEPENDENT',
    intelligent_batch: false,
    stops: [],
  });
});

it('serializes simultaneous acceptance and duplicate acknowledgements across pools', async () => {
  const { first, second } = await setup();
  const responses = await Promise.all([
    accept(first),
    accept(second, b),
    accept(first, b),
    accept(second),
  ]);
  expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200, 200]);
  expect(await routes()).toMatchObject([{ state: 'ACTIVE', version: 1 }]);
  expect((await offers()).filter((o) => o.slot_limit !== null)).toHaveLength(2);
});

it('handles competing workers and independent riders concurrently', async () => {
  const { riders } = await seedDispatch(db, 2);
  await readyOrders(db, 4);
  for (let i = 0; i < 2; i++) await Promise.all([tick(), tick(other)]);
  for (let i = 0; i < 4 && (await offers()).length < 4; i++) {
    await sql`UPDATE dispatch_requests SET next_attempt_at=clock_timestamp() WHERE misses>0 OR NOT EXISTS (SELECT FROM dispatch_offers d WHERE d.order_id=dispatch_requests.order_id)`.execute(
      db,
    );
    await tick();
  }
  const pending = await offers();
  expect(pending).toHaveLength(4);
  const results = await Promise.all(
    pending.map((o, i) => accept(o, i % 2 ? a : b)),
  );
  expect(results.every((r) => r.statusCode === 200)).toBe(true);
  expect((await routes()).map((r) => r.rider_id).sort()).toEqual(riders);
});

it('cancellation before second acceptance leaves no route', async () => {
  const { first, second, admin } = await setup();
  await accept(first);
  expect((await status(first, 'CANCELLED', b, admin.id)).statusCode).toBe(200);
  expect((await accept(second)).statusCode).toBe(200);
  expect(await routes()).toEqual([]);
});

it('cancellation dissolves a plan and a replacement cannot revive the old route', async () => {
  const { first, second, admin } = await pair();
  expect((await status(first, 'CANCELLED', b, admin.id)).statusCode).toBe(200);
  expect((await route(first.rider_id)).json()).toMatchObject({
    state: 'INDEPENDENT',
    order_ids: [second.order_id],
    stops: [],
  });
  expect(await routes()).toMatchObject([
    { state: 'CANCELLED', stops: [], version: 2 },
  ]);
  await readyOrders(db);
  expect(await tick()).toBe('offered');
  const replacement = (await offers())[2]!;
  expect((await accept(replacement)).statusCode).toBe(200);
  expect((await accept(first)).statusCode).toBe(409);
  expect(await routes()).toMatchObject([
    { state: 'CANCELLED' },
    {
      state: 'ACTIVE',
      order_a: second.order_id,
      order_b: replacement.order_id,
    },
  ]);
});

it('protects an onboard order and omits its pickup', async () => {
  const { first, second } = await setup();
  await accept(first);
  await status(first, 'PICKED_UP');
  expect((await accept(second)).statusCode).toBe(200);
  expect(await routes()).toMatchObject([{ stops: ['PB', 'DA', 'DB'] }]);
});

it.each(['PICKED_UP', 'DELIVERED', 'CANCELLED'])(
  'serializes %s against formation without a partner lock cycle',
  async (target) => {
    const { first, second, admin } = await setup();
    await accept(first);
    if (target === 'DELIVERED') await status(first, 'PICKED_UP');
    const result = await Promise.all([
      accept(second, b),
      status(first, target, a, target === 'CANCELLED' ? admin.id : undefined),
    ]);
    expect(result.map((r) => r.statusCode)).toEqual([200, 200]);
    const saved = await routes();
    if (target === 'PICKED_UP')
      expect(saved).toMatchObject([
        { state: 'ACTIVE', stops: ['PB', 'DA', 'DB'] },
      ]);
    else expect(saved.filter((r) => r.state === 'ACTIVE')).toEqual([]);
  },
);

it.each(['deadline', 'location'])(
  'rejects stale %s during second acceptance',
  async (evidence) => {
    const { first, second } = await setup();
    await accept(first);
    if (evidence === 'deadline')
      await sql`UPDATE dispatch_offers SET created_at=statement_timestamp()-interval '31 seconds',expires_at=statement_timestamp()-interval '1 second' WHERE offer_id=${second.offer_id}`.execute(
        db,
      );
    else
      await sql`UPDATE rider_locations SET received_at=clock_timestamp()-interval '60 seconds'`.execute(
        db,
      );
    expect((await accept(second, b)).statusCode).toBe(409);
    expect(await routes()).toEqual([]);
    expect(await offers()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          offer_id: first.offer_id,
          state: 'ACCEPTED',
        }),
        expect.objectContaining({
          offer_id: second.offer_id,
          state: 'PENDING',
        }),
      ]),
    );
  },
);

it('reconciles out-of-order pickups and concurrent updates, then releases exactly one slot per delivery', async () => {
  const { first, second } = await pair();
  await sql`UPDATE rider_locations SET received_at=clock_timestamp()-interval '60 seconds'`.execute(
    db,
  );
  expect((await status(second, 'PICKED_UP')).statusCode).toBe(200);
  expect(await routes()).toMatchObject([
    { version: 2, stops: ['PA', 'DA', 'DB'] },
  ]);
  expect((await status(first, 'PICKED_UP')).statusCode).toBe(200);
  expect(await routes()).toMatchObject([{ version: 3, stops: ['DA', 'DB'] }]);
  expect((await status(second, 'DELIVERED')).statusCode).toBe(200);
  expect((await route(first.rider_id)).json()).toMatchObject({
    state: 'INDEPENDENT',
    order_ids: [first.order_id],
    stops: [],
  });
  expect(await offers()).toMatchObject([
    { state: 'ACCEPTED', slot_limit: 2 },
    { state: 'COMPLETED', slot_limit: null },
  ]);
  expect((await status(first, 'DELIVERED')).statusCode).toBe(200);
  expect(await routes()).toMatchObject([
    { version: 4, state: 'DELIVERED', stops: [] },
  ]);
});

it('serializes simultaneous pickups without losing a version', async () => {
  const { first, second } = await pair();
  const results = await Promise.all([
    status(first, 'PICKED_UP', a),
    status(second, 'PICKED_UP', b),
  ]);
  expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
  expect(await routes()).toMatchObject([{ version: 3, stops: ['DA', 'DB'] }]);
});

it('rolls back acceptance and request closure when route insertion fails', async () => {
  const { first, second } = await setup();
  await accept(first);
  await sql`CREATE FUNCTION fail_route() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected'; END $$;
  CREATE TRIGGER reject_route AFTER INSERT ON rider_routes FOR EACH ROW EXECUTE FUNCTION fail_route()`.execute(
    db,
  );
  try {
    const result = await accept(second);
    expect(result.statusCode).toBe(500);
    expect(result.body).not.toContain('injected');
    expect(await routes()).toEqual([]);
    expect(await offers()).toMatchObject([
      { state: 'ACCEPTED' },
      { state: 'PENDING', slot_limit: 2 },
    ]);
    expect(
      (
        await db
          .selectFrom('dispatch_requests')
          .select('assigned_at')
          .where('order_id', '=', second.order_id)
          .executeTakeFirstOrThrow()
      ).assigned_at,
    ).toBeNull();
  } finally {
    await sql`DROP TRIGGER reject_route ON rider_routes; DROP FUNCTION fail_route()`.execute(
      db,
    );
  }
  expect((await accept(second)).statusCode).toBe(200);
});

it('recovers a batch in a new disabled API and completes it without creating another', async () => {
  const { first, second } = await pair();
  const original = (await route(first.rider_id)).json();
  const restarted = api(false);
  try {
    expect(
      (await route(first.rider_id, auth(first.rider_id), restarted)).json(),
    ).toEqual(original);
    expect((await status(first, 'PICKED_UP', restarted)).statusCode).toBe(200);
    expect((await status(first, 'DELIVERED', restarted)).statusCode).toBe(200);
    await readyOrders(db);
    expect(await processOne(db, 3000)).toBe('offered');
    expect((await accept((await offers())[2]!, restarted)).statusCode).toBe(
      200,
    );
    expect(await routes()).toMatchObject([{ state: 'DELIVERED' }]);
    expect((await route(second.rider_id)).json().state).toBe('INDEPENDENT');
  } finally {
    await restarted.close();
  }
});

it('retains third capacity and retires guidance for unaccounted work', async () => {
  const { rows } = await setup(3, 3);
  for (const o of rows) expect((await accept(o)).statusCode).toBe(200);
  expect(await routes()).toMatchObject([{ state: 'SUPERSEDED', version: 2 }]);
  expect((await route(rows[0]!.rider_id)).json()).toMatchObject({
    state: 'INDEPENDENT',
    stops: [],
  });
  expect((await offers()).filter((o) => o.slot_limit === 3)).toHaveLength(3);
});

it('requires the active owner and strict path and query validation', async () => {
  const { riders, admin, customer } = await setup(2, 1, 2);
  const [id, otherId] = riders;
  for (const [headers, code] of [
    [{}, 401],
    [auth(otherId!), 403],
    [auth(admin.id, 'ADMIN'), 403],
    [auth(customer, 'CUSTOMER'), 403],
  ] as const)
    expect((await route(id!, headers)).statusCode).toBe(code);
  expect((await route('bad', auth(id!))).statusCode).toBe(400);
  expect(
    (
      await a.inject({
        url: '/api/riders/' + id + '/route?extra=1',
        headers: auth(id!),
      })
    ).statusCode,
  ).toBe(400);
  await sql`UPDATE actors SET active=false WHERE id=${id}`.execute(db);
  expect((await route(id!)).statusCode).toBe(401);
});

it('supports route operations under the restricted runtime grants', async () => {
  const { first, second } = await setup();
  const disabled = api(false);
  try {
    await accept(first, disabled);
    await accept(second, disabled);
  } finally {
    await disabled.close();
  }
  await db.transaction().execute(async (tx) => {
    await sql`CREATE ROLE route_runtime NOLOGIN;
      GRANT SELECT, INSERT, UPDATE ON actors, rider_profiles, restaurant_profiles,
        customer_profiles, auth_credentials, orders, order_items, order_events,
        order_creation_keys, dispatch_requests, payment_events, rider_locations,
        dispatch_offers, rider_routes TO route_runtime;
      SET LOCAL ROLE route_runtime`.execute(tx);
    expect(
      await assess(tx, first.rider_id, second.order_id, defaults, false),
    ).toMatchObject({ event: 'confirmed' });
    expect((await guidance(first.rider_id).execute(tx)).rows).toHaveLength(2);
    await sql`UPDATE orders SET status='PICKED_UP' WHERE id=${first.order_id}`.execute(
      tx,
    );
    expect(
      await advance(tx, first.rider_id, first.order_id, 'PICKED_UP'),
    ).toMatchObject({ event: 'recalculated' });
    expect(
      (
        await sql`SELECT FROM pg_roles WHERE rolname=current_user AND NOT rolsuper AND NOT has_table_privilege('rider_routes','DELETE') AND NOT has_schema_privilege('public','CREATE')`.execute(
          tx,
        )
      ).rows,
    ).toHaveLength(1);
  });
  expect(await routes()).toMatchObject([{ version: 2 }]);
});

it('enforces distinct partners, unique active rider and valid remaining stops', async () => {
  await pair();
  await expect(
    sql`UPDATE rider_routes SET order_a=order_b`.execute(db),
  ).rejects.toMatchObject({ code: '23514' });
  await expect(
    sql`UPDATE rider_routes SET stops=ARRAY['DA','PA','DB']`.execute(db),
  ).rejects.toMatchObject({ code: '23514' });
  await expect(
    sql`INSERT INTO rider_routes (rider_id,order_a,order_b,stops,meters,seconds,decision)
    SELECT rider_id,order_b,order_a,stops,meters,seconds,decision FROM rider_routes`.execute(
      db,
    ),
  ).rejects.toMatchObject({ code: '23505' });
});
