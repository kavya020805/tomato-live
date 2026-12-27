import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDatabase } from '../../src/db/database.ts';
import { createMigrator, migrateToLatest } from '../../src/db/migrations.ts';
import { processOne } from '../../src/dispatch/process.ts';
import { issueToken } from '../../src/identity/auth.ts';
import type { Role } from '../../src/identity/model.ts';
import { createLogger } from '../../src/logger.ts';
import { testEnv } from '../support/config.ts';
import { readyOrders, seedDispatch } from '../support/dispatch.ts';
import { postgisImage } from './postgis-image.ts';

let pg: StartedPostgreSqlContainer, db: ReturnType<typeof openDatabase>;
const api = () =>
  createApp(
    loadConfig({
      ...testEnv,
      DATABASE_URL: pg.getConnectionUri(),
      LOG_LEVEL: 'silent',
    }),
  );
let a: ReturnType<typeof api>, b: ReturnType<typeof api>;
const tick = () => processOne(db, 3000);
const due = () =>
  sql`UPDATE dispatch_requests SET next_attempt_at=statement_timestamp()`.execute(
    db,
  );
interface Offer {
  offer_id: string;
  order_id: string;
  rider_id: string;
  slot: number;
  slot_limit: number | null;
  state: string;
  accepted_at: Date | null;
  resolved_at: Date | null;
}
async function offers() {
  return (
    await sql<Offer>`SELECT * FROM dispatch_offers ORDER BY created_at,offer_id`.execute(
      db,
    )
  ).rows;
}
beforeAll(async () => {
  pg = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  db = openDatabase(pg.getConnectionUri(), createLogger('silent'));
  expect(
    (await createMigrator(db).migrateTo('0006_dispatch')).error,
  ).toBeUndefined();
  a = api();
  b = api();
  await Promise.all([a.ready(), b.ready()]);
  await upgrade();
});
afterAll(async () => {
  try {
    await Promise.all([a?.close(), b?.close(), db?.destroy()]);
  } finally {
    await pg?.stop();
  }
});
beforeEach(async () => {
  await sql`TRUNCATE actors CASCADE`.execute(db);
});

function auth(id: string, role: Role = 'RIDER') {
  return { authorization: 'Bearer ' + issueToken(a.jwt, { id, role }) };
}
function path(o: Offer) {
  return '/api/riders/' + o.rider_id + '/offers/' + o.offer_id + '/accept';
}
function accept(o: Offer, app = a, empty = false) {
  return app.inject({
    method: 'POST',
    url: path(o),
    headers: auth(o.rider_id),
    ...(empty ? { payload: {} } : {}),
  });
}
function status(o: Offer, target: string, app = a, headers = auth(o.rider_id)) {
  return app.inject({
    method: 'POST',
    url: '/api/orders/' + o.order_id + '/status',
    headers,
    payload: {
      status: target,
      ...(target === 'CANCELLED' ? { reason: 'Closed' } : {}),
    },
  });
}
const read = (o: Offer, headers = auth(o.rider_id)) =>
  b.inject({ method: 'GET', url: '/api/orders/' + o.order_id, headers });
async function setup(capacity = 1, count = 1, riders = 1) {
  const people = await seedDispatch(db, riders, capacity);
  await readyOrders(db, count);
  for (let i = 0; i < count; i++) expect(await tick()).toBe('offered');
  const rows = await offers();
  return { ...people, o: rows[0]!, rows };
}
async function events(o: Offer) {
  return await db
    .selectFrom('order_events')
    .select(['status', 'sequence', 'actor_id'])
    .where('order_id', '=', o.order_id)
    .orderBy('sequence')
    .execute();
}

async function upgrade() {
  await seedDispatch(db, 1);
  await readyOrders(db, 3);
  await sql`INSERT INTO dispatch_offers(order_id,rider_id,attempt,slot,slot_limit,state,created_at,expires_at,resolved_at)
 SELECT q.order_id,p.actor_id,1,1,CASE WHEN n=1 THEN p.capacity END,
 (ARRAY['PENDING','EXPIRED','CANCELLED'])[n],statement_timestamp()-age,statement_timestamp()-age+interval '30 seconds',
 CASE WHEN n>1 THEN statement_timestamp() END
 FROM (SELECT order_id,row_number() over () AS n FROM dispatch_requests) q CROSS JOIN rider_profiles p
 CROSS JOIN LATERAL (SELECT CASE WHEN n=1 THEN interval '1 second' ELSE interval '31 seconds' END AS age) times`.execute(
    db,
  );
  const before = await offers();
  expect(
    (await createMigrator(db).migrateTo('0007_assignments')).results,
  ).toEqual([
    { migrationName: '0007_assignments', direction: 'Up', status: 'Success' },
  ]);
  expect(await offers()).toEqual(
    before.map((row) => ({ ...row, accepted_at: null })),
  );
  const pending = before.find((row) => row.state === 'PENDING')!;
  expect((await accept(pending)).statusCode).toBe(200);
  const accepted = await offers();
  expect((await createMigrator(db).migrateTo('0008_tracking')).results).toEqual(
    [{ migrationName: '0008_tracking', direction: 'Up', status: 'Success' }],
  );
  const locations =
    await sql`SELECT rider_id, position, received_at, observed_at FROM rider_locations`.execute(
      db,
    );
  expect(locations.rows).toHaveLength(1);
  expect((await migrateToLatest(db)).results).toEqual([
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
  expect(await migrateToLatest(db)).toEqual({ results: [] });
  expect(await offers()).toEqual(accepted);
  const upgradedLocations =
    await sql`SELECT rider_id, position, received_at, observed_at,
    movement_at, speed_mps, speed_samples FROM rider_locations`.execute(db);
  expect(upgradedLocations.rows).toEqual(
    locations.rows.map((row) => ({
      ...(row as object),
      movement_at: null,
      speed_mps: null,
      speed_samples: 0,
    })),
  );
  expect(
    (await offers()).find((row) => row.state === 'ACCEPTED'),
  ).toMatchObject({
    ...pending,
    state: 'ACCEPTED',
    accepted_at: expect.any(Date),
  });
}

it('checks bearer, role, path, concealed recipient, UUIDs and strict optional body', async () => {
  const { o, riders, admin, customer } = await setup(1, 1, 2);
  const restaurant = (
    await db
      .selectFrom('orders')
      .select('restaurant_id')
      .executeTakeFirstOrThrow()
  ).restaurant_id;
  const url = path(o);
  const headers = auth(o.rider_id);
  for (const [route, h, code] of [
    [url, {}, 401],
    [url, { authorization: 'Bearer invalid' }, 401],
    [url, auth(riders[1]!), 403],
    [url, auth(customer, 'CUSTOMER'), 403],
    [url, auth(restaurant, 'RESTAURANT'), 403],
    [url, auth(admin.id, 'ADMIN'), 403],
    [url.replace(o.rider_id, 'bad'), headers, 400],
    [url.replace(o.offer_id, 'bad'), headers, 400],
    [url.replace(o.offer_id, randomUUID()), headers, 404],
    [url + '?capacity=2', headers, 400],
  ] as const) {
    const res = await a.inject({ method: 'POST', url: route, headers: h });
    expect(res.statusCode).toBe(code);
    expect(res.json().error.request_id).toEqual(expect.any(String));
  }
  for (const payload of [{ rider_id: o.rider_id }, [], 'null'])
    expect(
      (
        await a.inject({
          method: 'POST',
          url,
          headers: { ...headers, 'content-type': 'application/json' },
          payload,
        })
      ).statusCode,
    ).toBe(400);
  const denied = await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      accept({ ...o, rider_id: riders[1]! }, i % 2 ? a : b),
    ),
  );
  expect(
    denied.every(
      (res) => res.statusCode === 404 && !res.body.includes(o.order_id),
    ),
  ).toBe(true);
  expect(await offers()).toEqual([o]);
  const res = await accept(o, b, true);
  expect(res.statusCode).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(
    (
      await a.inject({
        method: 'POST',
        url,
        headers: {
          ...headers,
          'content-type': 'application/json',
          'content-length': '0',
        },
      })
    ).statusCode,
  ).toBe(200);
});

it.each([
  'disabled',
  'offline',
  'unpaid',
  'invalidated',
  'not ready',
  'sequence',
])('rejects %s before conversion', async (change) => {
  const { o } = await setup();
  const mutations = {
    disabled: sql`UPDATE actors SET active=false WHERE role='RIDER'`,
    offline: sql`UPDATE rider_locations SET received_at=statement_timestamp()-interval '60 seconds'`,
    unpaid: sql`UPDATE orders SET payment_status='PENDING'`,
    invalidated: sql`UPDATE dispatch_requests SET invalidated_at=statement_timestamp()`,
    'not ready': sql`UPDATE orders SET status='ACCEPTED'`,
    sequence: sql`UPDATE orders SET version=version+1`,
  };
  await mutations[change as keyof typeof mutations].execute(db);
  expect((await accept(o)).statusCode).toBe(change === 'disabled' ? 401 : 409);
  expect(await offers()).toEqual([o]);
});

it('rejects exact deadline at storage, late acceptance before cleanup and stale retry after rotation', async () => {
  const { o } = await setup(1, 1, 2);
  await expect(
    sql`UPDATE dispatch_offers SET state='ACCEPTED',accepted_at=expires_at`.execute(
      db,
    ),
  ).rejects.toMatchObject({ constraint: 'offer_deadline' });
  await sql`UPDATE dispatch_offers SET created_at=created_at-interval '30 seconds',expires_at=expires_at-interval '30 seconds'`.execute(
    db,
  );
  expect((await accept(o)).statusCode).toBe(409);
  await due();
  const [result, outcome] = await Promise.all([accept(o, b), tick()]);
  expect(result.statusCode).toBe(409);
  if (outcome === 'idle') expect(await tick()).toBe('expired');
  else expect(outcome).toBe('expired');
  expect(await tick()).toBe('offered');
  expect((await accept(o)).statusCode).toBe(409);
  const rows = await offers();
  expect(rows.map((row) => row.state)).toEqual(['EXPIRED', 'PENDING']);
  expect(rows[1]?.rider_id).not.toBe(o.rider_id);
});

it.each(['offline', 'inactive'])(
  'rechecks %s eligibility after waiting on the profile',
  async (change) => {
    const { o } = await setup();
    let request: ReturnType<typeof accept> | undefined;
    await db.transaction().execute(async (tx) => {
      const pid = (
        await sql<{
          pid: number;
        }>`SELECT pg_backend_pid() AS pid FROM rider_profiles FOR UPDATE`.execute(
          tx,
        )
      ).rows[0]!.pid;
      request = accept(o, b);
      for (let i = 0; i < 100; i++) {
        const { rows } =
          await sql`SELECT FROM pg_stat_activity WHERE wait_event_type='Lock'
 AND query LIKE '%rider_profiles%' AND ${pid}=ANY(pg_blocking_pids(pid))`.execute(
            db,
          );
        if (rows.length) {
          if (change === 'offline')
            await sql`UPDATE rider_locations SET received_at=statement_timestamp()-interval '60 seconds'`.execute(
              tx,
            );
          else
            await sql`UPDATE actors SET active=false WHERE role='RIDER'`.execute(
              tx,
            );
          return;
        }
        await wait(10);
      }
      throw new Error('No profile lock wait');
    });
    expect((await request)?.statusCode).toBe(change === 'offline' ? 409 : 401);
    expect(await offers()).toEqual([o]);
  },
);

it('starts before expiry, waits on the final offer lock through expiry, then refuses conversion', async () => {
  const { o } = await setup();
  await sql`UPDATE dispatch_offers SET created_at=statement_timestamp()-interval '29 seconds',expires_at=statement_timestamp()+interval '1 second'`.execute(
    db,
  );
  let request: ReturnType<typeof accept> | undefined;
  await db.transaction().execute(async (tx) => {
    const pid = (
      await sql<{
        pid: number;
      }>`SELECT pg_backend_pid() AS pid FROM dispatch_offers FOR UPDATE`.execute(
        tx,
      )
    ).rows[0]!.pid;
    request = accept(o, b);
    for (let i = 0; i < 150; i++) {
      const { rows } =
        await sql`SELECT FROM pg_stat_activity a CROSS JOIN dispatch_offers d
 WHERE a.wait_event_type='Lock' AND a.query LIKE '%dispatch_offers%' AND a.query_start < d.expires_at
 AND clock_timestamp() >= d.expires_at AND ${pid}=ANY(pg_blocking_pids(a.pid))`.execute(
          db,
        );
      if (rows.length) return;
      await wait(10);
    }
    throw new Error('No lock wait spanning deadline');
  });
  expect((await request)?.statusCode).toBe(409);
  expect((await offers())[0]?.state).toBe('PENDING');
});

it('serializes 100 accepts and worker claims across pools without changing the READY event or slot', async () => {
  const { o } = await setup();
  await due();
  const [responses] = await Promise.all([
    Promise.all(
      Array.from({ length: 100 }, (_, i) => accept(o, i % 2 ? a : b)),
    ),
    tick(),
    tick(),
  ]);
  for (const response of responses) {
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      order_id: o.order_id,
      rider_id: o.rider_id,
      offer_id: o.offer_id,
      status: 'ACCEPTED',
    });
  }
  expect(await offers()).toEqual([
    { ...o, state: 'ACCEPTED', accepted_at: expect.any(Date) },
  ]);
  expect(await events(o)).toHaveLength(1);
  expect(
    (
      await sql`SELECT FROM dispatch_requests q JOIN dispatch_offers d USING(order_id)
 WHERE q.assigned_at=d.accepted_at AND d.accepted_at<d.expires_at`.execute(db)
    ).rows,
  ).toHaveLength(1);
  await due();
  expect(await tick()).toBe('idle');
});

it('answers retries of a committed acceptance without waiting for the order', async () => {
  const { o, rows } = await setup(2, 2);
  const pending = rows[1]!;
  expect((await accept(o)).statusCode).toBe(200);
  await db.transaction().execute(async (tx) => {
    await sql`SELECT FROM orders FOR UPDATE`.execute(tx);
    // More retries than both pools hold. Each would wait here if it queued for
    // the order, and the ones behind it would run out of time for a connection.
    const retries = await Promise.all(
      Array.from({ length: 30 }, (_, i) => accept(o, i % 2 ? a : b)),
    );
    expect(new Set(retries.map((res) => res.statusCode))).toEqual(
      new Set([200]),
    );
    // A first acceptance still has to take its turn.
    const first = accept(pending, b);
    expect(await Promise.race([first, wait(300)])).toBeUndefined();
    expect((await offers()).map((row) => row.state)).toEqual([
      'ACCEPTED',
      'PENDING',
    ]);
    void first;
  });
  await expect
    .poll(async () => (await offers()).map((row) => row.state))
    .toEqual(['ACCEPTED', 'ACCEPTED']);
  // The shortcut never outlives the assignment.
  const cancel = await status(o, 'CANCELLED', a, auth(o.rider_id, 'RIDER'));
  expect(cancel.statusCode).toBe(403);
  await sql`UPDATE actors SET active=false WHERE id=${o.rider_id}`.execute(db);
  expect((await accept(o)).statusCode).toBe(401);
});

it('grants active access only, tolerates movement and GPS loss and releases once across concurrent deliveries', async () => {
  const { o, customer, admin, riders } = await setup(1, 1, 2);
  const wrong = auth(riders[1]!);
  const restaurant = auth(
    (
      await db
        .selectFrom('orders')
        .select('restaurant_id')
        .executeTakeFirstOrThrow()
    ).restaurant_id,
    'RESTAURANT',
  );
  const owner = auth(customer, 'CUSTOMER');
  const ops = auth(admin.id, 'ADMIN');
  expect((await read(o)).statusCode).toBe(403);
  expect((await status(o, 'PICKED_UP')).statusCode).toBe(403);
  await sql`UPDATE rider_locations SET position=(SELECT delivery_location FROM orders)`.execute(
    db,
  );
  expect((await accept(o)).statusCode).toBe(200);
  for (const headers of [owner, restaurant, ops, auth(o.rider_id)]) {
    expect((await read(o, headers)).json()).toMatchObject({
      status: 'READY',
      rider_id: o.rider_id,
      total: 100,
    });
  }
  expect((await read(o, wrong)).statusCode).toBe(403);
  for (const headers of [owner, restaurant, ops, wrong])
    expect((await status(o, 'PICKED_UP', b, headers)).statusCode).toBe(403);
  expect((await status(o, 'DELIVERED')).statusCode).toBe(409);
  await sql`UPDATE rider_locations SET received_at=statement_timestamp()-interval '61 seconds'`.execute(
    db,
  );
  expect((await status(o, 'PICKED_UP')).statusCode).toBe(200);
  expect((await status(o, 'PICKED_UP')).statusCode).toBe(409);
  expect((await status(o, 'CANCELLED', b, ops)).statusCode).toBe(409);
  expect((await status(o, 'DELIVERED', b, wrong)).statusCode).toBe(403);
  expect((await accept(o, b)).statusCode).toBe(200);
  expect((await offers())[0]).toMatchObject({
    slot_limit: 1,
    state: 'ACCEPTED',
  });
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => status(o, 'DELIVERED', i % 2 ? a : b)),
  );
  expect(results.map((r) => r.statusCode).sort()).toEqual([
    200,
    ...Array<number>(19).fill(403),
  ]);
  expect(await events(o)).toEqual([
    { status: 'READY', sequence: 3, actor_id: expect.any(String) },
    { status: 'PICKED_UP', sequence: 4, actor_id: o.rider_id },
    { status: 'DELIVERED', sequence: 5, actor_id: o.rider_id },
  ]);
  expect((await offers())[0]).toMatchObject({
    state: 'COMPLETED',
    slot_limit: null,
    accepted_at: expect.any(Date),
    resolved_at: expect.any(Date),
  });
  expect((await read(o)).statusCode).toBe(403);
  expect((await read(o, owner)).json()).toMatchObject({
    status: 'DELIVERED',
    payment_status: 'SUCCEEDED',
  });
  expect((await accept(o)).statusCode).toBe(409);
});

it('keeps one slot occupied across restart and pickup until delivery', async () => {
  const { o } = await setup();
  expect((await accept(o)).statusCode).toBe(200);
  await a.close();
  a = api();
  await a.ready();
  await readyOrders(db);
  expect(await tick()).toBe('unavailable');
  expect((await status(o, 'PICKED_UP')).statusCode).toBe(200);
  await due();
  expect(await tick()).toBe('unavailable');
  expect((await status(o, 'DELIVERED')).statusCode).toBe(200);
  await due();
  expect(await tick()).toBe('offered');
  expect((await offers())[1]).toMatchObject({ slot: o.slot, state: 'PENDING' });
});

it('accepts two in parallel, delivers one, cancels the other and protects both reused slots from late requests', async () => {
  const { o, rows, admin } = await setup(2, 2);
  const second = rows[1]!;
  const cancel = () => status(second, 'CANCELLED', b, auth(admin.id, 'ADMIN'));
  await readyOrders(db, 2);
  const [one, two, blocked] = await Promise.all([
    accept(o),
    accept(second, b),
    tick(),
  ]);
  expect([one.statusCode, two.statusCode, blocked]).toEqual([
    200,
    200,
    'unavailable',
  ]);
  expect(await tick()).toBe('unavailable');
  const accepted = (await offers())[1]!;
  expect((await status(o, 'PICKED_UP')).statusCode).toBe(200);
  expect((await status(o, 'DELIVERED')).statusCode).toBe(200);
  await due();
  expect(await tick()).toBe('offered');
  expect(await tick()).toBe('unavailable');
  expect((await offers())[1]).toEqual(accepted);
  expect((await cancel()).statusCode).toBe(200);
  await sql`UPDATE dispatch_requests SET next_attempt_at=statement_timestamp() WHERE misses>0`.execute(
    db,
  );
  expect(await tick()).toBe('offered');
  const after = await offers();
  expect(after[1]).toMatchObject({
    ...accepted,
    state: 'CANCELLED',
    resolved_at: expect.any(Date),
    slot_limit: null,
  });
  expect(after.slice(2).map((r) => r.slot)).toEqual([o.slot, second.slot]);
  expect((await cancel()).statusCode).toBe(409);
  expect((await accept(second)).statusCode).toBe(409);
  expect((await status(second, 'PICKED_UP')).statusCode).toBe(403);
  expect((await status(o, 'DELIVERED')).statusCode).toBe(403);
  expect(await offers()).toEqual(after);
});

it.each(['before', 'after', 'racing'])(
  'cancels %s acceptance without losing payment or reviving work',
  async (timing) => {
    const { o, admin } = await setup();
    const cancel = () => status(o, 'CANCELLED', b, auth(admin.id, 'ADMIN'));
    if (timing === 'racing') await due();
    const [accepted, cancelled] =
      timing === 'before'
        ? [undefined, await cancel()]
        : timing === 'after'
          ? [await accept(o), await cancel()]
          : await Promise.all([accept(o), cancel(), tick()]);
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json()).toMatchObject({
      status: 'CANCELLED',
      refund_required: true,
      payment_status: 'SUCCEEDED',
    });
    if (timing === 'after') expect(accepted?.statusCode).toBe(200);
    if (accepted) expect([200, 409]).toContain(accepted.statusCode);
    const won = accepted?.statusCode === 200;
    expect((await offers())[0]).toMatchObject({
      state: 'CANCELLED',
      slot_limit: null,
      accepted_at: won ? expect.any(Date) : null,
    });
    expect(
      (
        await sql`SELECT FROM dispatch_requests JOIN payment_events USING(order_id)
 WHERE invalidated_at IS NOT NULL AND (assigned_at IS NOT NULL)=${won}`.execute(
          db,
        )
      ).rows,
    ).toHaveLength(1);
    expect((await accept(o)).statusCode).toBe(409);
    expect((await read(o)).statusCode).toBe(403);
    expect((await status(o, 'PICKED_UP')).statusCode).toBe(403);
    await due();
    expect(await tick()).toBe('idle');
  },
);

it('rejects missing occupancy, missing acceptance evidence and spurious timestamps', async () => {
  await setup();
  for (const change of [
    sql`slot_limit=NULL`,
    sql`state='ACCEPTED'`,
    sql`accepted_at=created_at`,
    sql`state='COMPLETED',slot_limit=NULL,resolved_at=clock_timestamp()`,
    sql`state='CANCELLED',slot_limit=NULL`,
    sql`state='CANCELLED',slot_limit=NULL,accepted_at=expires_at,resolved_at=expires_at`,
  ]) {
    await expect(
      sql`UPDATE dispatch_offers SET ${change}`.execute(db),
    ).rejects.toMatchObject({ code: '23514' });
  }
});

it.each(['DELIVERED', 'CANCELLED'])(
  'reads only coherent snapshots across assignment and %s',
  async (end) => {
    const { o, customer, admin } = await setup();
    const observe = async () => {
      const result = await read(o, auth(customer, 'CUSTOMER'));
      expect(result.statusCode).toBe(200);
      const { status, rider_id } = result.json();
      return [status, rider_id];
    };
    const before = await observe();
    const change = async () => {
      expect((await accept(o)).statusCode).toBe(200);
      if (end === 'DELIVERED') {
        expect((await status(o, 'PICKED_UP')).statusCode).toBe(200);
        expect((await status(o, end)).statusCode).toBe(200);
      } else
        expect(
          (await status(o, end, a, auth(admin.id, 'ADMIN'))).statusCode,
        ).toBe(200);
    };
    const [, samples] = await Promise.all([
      change(),
      Promise.all(Array.from({ length: 16 }, async () => observe())),
    ]);
    expect(before).toEqual(['READY', undefined]);
    const possible = [before, ['READY', o.rider_id], [end, undefined]];
    if (end === 'DELIVERED') possible.push(['PICKED_UP', o.rider_id]);
    for (const snapshot of samples) expect(possible).toContainEqual(snapshot);
    expect(await observe()).toEqual([end, undefined]);
  },
);

it('serializes pickup against READY cancellation', async () => {
  const { o, admin } = await setup();
  expect((await accept(o)).statusCode).toBe(200);
  const [pickup, cancel] = await Promise.all([
    status(o, 'PICKED_UP'),
    status(o, 'CANCELLED', b, auth(admin.id, 'ADMIN')),
  ]);
  const won = pickup.statusCode === 200;
  expect([pickup.statusCode, cancel.statusCode]).toEqual(
    won ? [200, 409] : [403, 200],
  );
  expect((await events(o)).map((row) => row.status)).toEqual([
    'READY',
    won ? 'PICKED_UP' : 'CANCELLED',
  ]);
  expect((await offers())[0]).toMatchObject({
    state: won ? 'ACCEPTED' : 'CANCELLED',
    slot_limit: won ? 1 : null,
  });
});

it.each(['conversion', 'queue', 'pickup', 'delivery', 'cancel'])(
  'rolls back a failed %s and permits exactly one retry',
  async (stage) => {
    const { o, admin } = await setup();
    const first = stage === 'conversion' || stage === 'queue';
    if (!first) expect((await accept(o)).statusCode).toBe(200);
    if (stage === 'delivery')
      expect((await status(o, 'PICKED_UP')).statusCode).toBe(200);
    const perform = () =>
      first
        ? accept(o)
        : stage === 'cancel'
          ? status(o, 'CANCELLED', a, auth(admin.id, 'ADMIN'))
          : status(o, stage === 'delivery' ? 'DELIVERED' : 'PICKED_UP');
    const snapshot = async () => ({
      offers: await offers(),
      events: await events(o),
      orders: await db.selectFrom('orders').selectAll().execute(),
      requests: await db.selectFrom('dispatch_requests').selectAll().execute(),
    });
    const before = await snapshot();
    const table = sql.table(
      stage === 'queue'
        ? 'dispatch_requests'
        : stage === 'pickup'
          ? 'order_events'
          : 'dispatch_offers',
    );
    await sql`CREATE OR REPLACE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RAISE EXCEPTION 'injected'; END$$`.execute(
      db,
    );
    await sql`CREATE CONSTRAINT TRIGGER fail AFTER INSERT OR UPDATE ON ${table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_change()`.execute(
      db,
    );
    try {
      expect((await perform()).statusCode).toBe(500);
      expect(await snapshot()).toEqual(before);
    } finally {
      await sql`DROP TRIGGER fail ON ${table}`.execute(db);
    }
    expect((await perform()).statusCode).toBe(200);
    expect(await events(o)).toHaveLength(before.events.length + Number(!first));
    expect((await offers())[0]?.state).toBe(
      stage === 'delivery'
        ? 'COMPLETED'
        : stage === 'cancel'
          ? 'CANCELLED'
          : 'ACCEPTED',
    );
  },
);
