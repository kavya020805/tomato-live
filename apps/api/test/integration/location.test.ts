import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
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
import { issueToken } from '../../src/identity/auth.ts';
import {
  findNearbyRiders,
  isRiderOnline,
  onlineRider,
} from '../../src/location/search.ts';
import { recordLocation } from '../../src/location/service.ts';
import { createLogger } from '../../src/logger.ts';
import { testEnv } from '../support/config.ts';
import { postgisImage } from './postgis-image.ts';

type Actor = { id: string; token: string };
const pickup = { lat: 23.0225, lng: 72.5714 };
const search = { pickup, radiusMeters: 1000, limit: 10 };
let container: StartedPostgreSqlContainer;
let db: ReturnType<typeof openDatabase>;
const apps: ReturnType<typeof createApp>[] = [];
const logs: string[] = [];
const logger = createLogger('info', { write: (line) => logs.push(line) });
let rider: Actor,
  other: Actor,
  admin: Actor,
  customer: Actor,
  restaurant: Actor;
function instance() {
  return createApp(
    loadConfig({
      ...testEnv,
      DATABASE_URL: container.getConnectionUri(),
      ENABLE_EVAL_ENDPOINTS: 'true',
    }),
    { logger },
  );
}
async function provision(count: number) {
  const response = await apps[0]!.inject({
    method: 'POST',
    url: '/api/eval/actors',
    payload: {
      customers: 1,
      restaurants: 1,
      riders: count,
      rider_capacity: 2,
      near: pickup,
    },
  });
  expect(response.statusCode).toBe(200);
  return response.json<{
    riders: [Actor, Actor, ...Actor[]];
    restaurants: [Actor];
    customers: [Actor];
  }>();
}

beforeAll(async () => {
  container = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  db = openDatabase(container.getConnectionUri(), logger, 10000);
  expect(
    (await createMigrator(db).migrateTo('0004_payments')).error,
  ).toBeUndefined();
  apps.push(instance(), instance());
  const initial = await provision(2);
  [rider, other] = initial.riders;
  customer = initial.customers[0];
  restaurant = initial.restaurants[0];
  const actor = { id: randomUUID(), role: 'ADMIN' } as const;
  await db
    .insertInto('actors')
    .values({ ...actor, eval_batch_id: null })
    .execute();
  admin = { ...actor, token: issueToken(apps[0]!.jwt, actor) };
  expect(await migrateToLatest(db)).toEqual({
    results: [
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
    ],
  });
  expect(await migrateToLatest(db)).toEqual({ results: [] });
  await apps[1]!.ready();
});
beforeEach(async () => {
  await db.deleteFrom('rider_locations').execute();
});
afterAll(async () => {
  try {
    await Promise.all([...apps.map((app) => app.close()), db?.destroy()]);
  } finally {
    await container?.stop();
  }
});

function ping(
  actor: Actor,
  payload: object | string = pickup,
  id = actor.id,
  app = 0,
) {
  return apps[app]!.inject({
    method: 'POST',
    url: '/api/riders/' + id + '/location',
    headers: {
      ...(actor.token ? { authorization: 'Bearer ' + actor.token } : {}),
      'content-type': 'application/json',
    },
    payload,
  });
}
function locations() {
  return db
    .selectFrom('rider_locations')
    .selectAll()
    .select([
      sql<number>`ST_X(position::geometry)`.as('lng'),
      sql<number>`ST_Y(position::geometry)`.as('lat'),
    ])
    .execute();
}
async function clock() {
  return (
    await sql<{ now: Date }>`SELECT statement_timestamp() AS now`.execute(db)
  ).rows[0]!.now.getTime();
}
async function disable(actor: Actor) {
  await db
    .updateTable('actors')
    .set({ active: false })
    .where('id', '=', actor.id)
    .execute();
}

it('upgrades populated Phase 3 profiles offline, persists a single point through restart and leaves identity untouched', async () => {
  const identity = () =>
    db
      .selectFrom('actors')
      .innerJoin('rider_profiles', 'actor_id', 'id')
      .selectAll()
      .where('id', '=', rider.id)
      .executeTakeFirstOrThrow();
  const before = await identity();
  expect(await isRiderOnline(db, rider.id)).toBe(false);
  expect(await findNearbyRiders(db, search)).toEqual([]);
  const result = await ping(rider, pickup, rider.id.toUpperCase());
  expect(result.statusCode).toBe(200);
  expect(result.json()).toEqual({
    rider_id: rider.id,
    ...pickup,
    online: true,
    received_at: expect.stringMatching(/Z$/),
  });
  expect(await locations()).toMatchObject([
    { ...pickup, rider_id: rider.id, observed_at: null },
  ]);
  const next = { lat: 23.0123456, lng: 72.5765432 };
  expect((await ping(rider, next)).statusCode).toBe(200);
  await apps[0]!.close();
  apps[0] = instance();
  await apps[0].ready();
  expect(await locations()).toMatchObject([next]);
  expect(await isRiderOnline(db, rider.id)).toBe(true);
  expect(await identity()).toEqual(before);
  for (const value of [rider.token, String(next.lat), String(next.lng)])
    expect(logs.join('')).not.toContain(value);
});

it.each([
  [0, 0],
  [90, 180],
  [-90, -180],
])('accepts lat %i lng %i', async (lat, lng) => {
  expect((await ping(rider, { lat, lng })).statusCode).toBe(200);
  expect(await locations()).toMatchObject([{ lat, lng }]);
});

it.each([
  { lat: null },
  { lng: null },
  { lat: '1' },
  { lng: '2' },
  { lat: true },
  { lat: 90.01 },
  { lat: -90.01 },
  { lng: 180.1 },
  { lng: -180.1 },
  { observed_at: null },
  { observed_at: 'no' },
  { observed_at: '2026-02-30T12:00:00Z' },
  { observed_at: '2026-02-01T12:00:00' },
  { observed_at: '2026-01-01T12:00:00.0001Z' },
  { observed_at: '2026-01-01T23:59:60Z' },
  { capacity: 1 },
  { online: true },
  { last_seen: 1 },
  { revision: 1 },
  { rider_id: randomUUID() },
  { accuracy: 1 },
])('rejects invalid shape or value %o', async (fields) => {
  const response = await ping(rider, { ...pickup, ...fields });
  expect(response.statusCode).toBe(400);
  expect(response.json()).toMatchObject({
    error: { code: 'VALIDATION_ERROR' },
  });
  expect(await locations()).toHaveLength(0);
});

it('rejects overflow, malformed IDs, excessive size and future time', async () => {
  for (const body of [{}, { lat: 1 }, { lng: 1 }])
    expect((await ping(rider, body)).statusCode).toBe(400);
  for (const body of [
    '{"lat":1e999,"lng":0}',
    '{"lat":0,"lng":-1e999}',
    'null',
  ])
    expect((await ping(rider, body)).statusCode).toBe(400);
  expect((await ping(rider, pickup, 'invalid')).statusCode).toBe(400);
  expect(
    (await ping(rider, ' '.repeat(1024) + JSON.stringify(pickup))).statusCode,
  ).toBe(413);
  expect(
    (
      await ping(rider, {
        ...pickup,
        observed_at: new Date((await clock()) + 30000).toISOString(),
      })
    ).statusCode,
  ).toBe(400);
  expect(await locations()).toHaveLength(0);
});
it('enforces verified active RIDER ownership including admin denial and the profile FK', async () => {
  for (const token of ['', 'invalid'])
    expect((await ping({ ...rider, token })).statusCode).toBe(401);
  for (const actor of [customer, restaurant, admin, other])
    expect((await ping(actor, pickup, rider.id)).statusCode).toBe(403);
  const disabled = (await provision(2)).riders[0];
  await disable(disabled);
  expect((await ping(disabled)).statusCode).toBe(401);
  await expect(
    recordLocation(db, customer.id, pickup, null),
  ).rejects.toMatchObject({ code: '23503' });
  expect(await locations()).toHaveLength(0);
});

it('rejects stale first pings, replays and regressions without moving or extending receipt', async () => {
  const now = await clock();
  const send = (ms: number, lat = 0) =>
    ping(rider, {
      ...pickup,
      lat,
      observed_at: new Date(now + ms).toISOString(),
    });
  expect((await send(-61000)).statusCode).toBe(409);
  expect(await locations()).toHaveLength(0);
  expect((await send(-3000)).statusCode).toBe(200);
  const saved = await locations();
  for (const ms of [-3000, -4000, -11000]) {
    const result = await send(ms, 1);
    expect(result.statusCode).toBe(409);
    expect(result.json()).toMatchObject({ error: { code: 'STALE_LOCATION' } });
  }
  expect(await locations()).toEqual(saved);
  expect((await send(-1000, 2)).statusCode).toBe(200);
  expect(await locations()).toMatchObject([{ lat: 2 }]);
});

it('orders mixed pings by source time or receipt and bounds a fast clock', async () => {
  expect((await ping(rider)).statusCode).toBe(200);
  const now = await clock();
  const send = (ms: number) =>
    ping(rider, { ...pickup, observed_at: new Date(now + ms).toISOString() });
  expect((await send(-5000)).statusCode).toBe(409);
  expect((await send(3000)).statusCode).toBe(200);
  expect((await ping(rider)).statusCode).toBe(409);
  expect(
    (
      await ping(other, {
        ...pickup,
        observed_at: new Date(now - 2000).toISOString(),
      })
    ).statusCode,
  ).toBe(200);
  expect((await ping(other)).statusCode).toBe(200);
  expect(
    (await locations()).find((row) => row.rider_id === other.id)?.observed_at,
  ).toBeNull();
});

it('uses a strict database-time cutoff to the microsecond', async () => {
  const { rows } = await sql<{ online: boolean }>`
    SELECT ${onlineRider} AS online
    FROM (VALUES
      -- Use the same clock as the predicate, without a round trip.
      (${rider.id}::uuid,statement_timestamp()-interval '59.999999 seconds'),
      (${rider.id}::uuid,statement_timestamp()-interval '60 seconds'),
      (${rider.id}::uuid,statement_timestamp()-interval '60.000001 seconds')
    ) l(rider_id,received_at)
    ORDER BY received_at DESC
  `.execute(db);
  expect(rows.map((r) => r.online)).toEqual([true, false, false]);
});

it('keeps expired points offline, restores with fresh receipt and filters disabled accounts immediately', async () => {
  const [moving, inactive, missing] = (await provision(3)).riders;
  for (const actor of [moving, inactive])
    expect((await ping(actor)).statusCode).toBe(200);
  await disable(inactive);
  await db
    .updateTable('rider_locations')
    .set({ received_at: sql`statement_timestamp()-interval '60 seconds'` })
    .where('rider_id', '=', moving.id)
    .execute();
  for (const actor of [moving, inactive, missing!])
    expect(await isRiderOnline(db, actor.id)).toBe(false);
  expect(await locations()).toHaveLength(2);
  expect(await findNearbyRiders(db, search)).toEqual([]);
  expect((await ping(moving)).statusCode).toBe(200);
  expect(await findNearbyRiders(db, search)).toMatchObject([
    { rider_id: moving.id, capacity: 2, distance_meters: 0 },
  ]);
});

it('ranks independently provisioned riders, breaks ties by UUID before limiting and accepts a transaction', async () => {
  const [a, b] = (await provision(2)).riders;
  const [c, d] = (await provision(2)).riders;
  for (const [actor, offset] of [
    [a, 0],
    [b, 0.001],
    [c, 0.001],
    [d, 0.01],
  ] as const) {
    expect(
      (await ping(actor, { ...pickup, lat: pickup.lat + offset })).statusCode,
    ).toBe(200);
  }
  const results = await db
    .transaction()
    .execute((tx) => findNearbyRiders(tx, search));
  const ids = [a.id, ...[b.id, c.id].sort()];
  expect(results.map((r) => r.rider_id)).toEqual(ids);
  expect(results[1]?.distance_meters).toBeCloseTo(110.74, 1);
  expect(
    (await findNearbyRiders(db, { ...search, limit: 2 })).map(
      (r) => r.rider_id,
    ),
  ).toEqual(ids.slice(0, 2));
});

it.each([
  [0, 0, 0, 0.001, 111.31949],
  [0, 179.999, 0, -179.999, 222.63898],
  [-33, -70, -33, -70.001, 93.453],
  [90, 180, 90, -180, 0],
])('checks WGS84 distances near %f %f', async (lat, lng, x, y, meters) => {
  expect((await ping(rider, { lat: x, lng: y })).statusCode).toBe(200);
  const query = {
    ...search,
    pickup: { lat, lng },
    radiusMeters: meters + 0.05,
  };
  const result = await findNearbyRiders(db, query);
  expect(result[0]?.distance_meters).toBeCloseTo(meters, 2);
  if (meters > 0)
    expect(
      await findNearbyRiders(db, { ...query, radiusMeters: meters - 0.05 }),
    ).toEqual([]);
});

it('retains the nearest spheroidal match even when spherical order differs', async () => {
  expect((await ping(rider, { lat: 0, lng: 0.001 })).statusCode).toBe(200);
  expect((await ping(other, { lat: 0.001003, lng: 0 })).statusCode).toBe(200);
  const result = await findNearbyRiders(db, {
    ...search,
    pickup: { lat: 0, lng: 0 },
    limit: 1,
  });
  expect(result[0]?.rider_id).toBe(other.id);
  expect(result[0]?.distance_meters).toBeCloseTo(110.906, 2);
});

it('serializes concurrent first inserts and updates across pools by observation time', async () => {
  const base = (await clock()) - 4000;
  const responses = await Promise.all(
    Array.from({ length: 40 }, (_, i) => {
      const n = (i * 17) % 40;
      return ping(
        rider,
        {
          ...pickup,
          lat: n,
          observed_at: new Date(base + n * 50).toISOString(),
        },
        rider.id,
        i % 2,
      );
    }),
  );
  expect(responses.every((r) => [200, 409].includes(r.statusCode))).toBe(true);
  expect(responses.some((r) => r.statusCode === 200)).toBe(true);
  expect(await locations()).toMatchObject([
    { lat: 39, observed_at: new Date(base + 39 * 50) },
  ]);
});

it('rechecks a blocked conflict against the committed winner', async () => {
  const now = await clock();
  let pending: Promise<number> | undefined;
  await db.transaction().execute(async (tx) => {
    await recordLocation(tx, rider.id, pickup, new Date(now));
    pending = ping(
      rider,
      { ...pickup, lat: 0, observed_at: new Date(now - 1000).toISOString() },
      rider.id,
      1,
    ).then((response) => response.statusCode);
    const deadline = performance.now() + 1500;
    while (performance.now() < deadline) {
      const result =
        await sql`SELECT FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))`.execute(
          tx,
        );
      if (result.rows.length) return;
      await setImmediate();
    }
    throw new Error('Location writer did not block');
  });
  expect(await pending).toBe(409);
  expect(await locations()).toMatchObject([pickup]);
});

it('learns bounded movement across pools and isolates rejected, noisy and implausible pings', async () => {
  const now = await clock();
  const send = (seconds: number, offset: number, app: number) =>
    ping(
      rider,
      {
        ...pickup,
        lat: pickup.lat + offset,
        observed_at: new Date(now + seconds * 1000).toISOString(),
      },
      rider.id,
      app,
    );
  expect((await send(-9, 0, 0)).statusCode).toBe(200);
  expect((await send(-6, 0.00015, 1)).statusCode).toBe(200);
  const [first] = await locations();
  expect(first).toMatchObject({
    speed_samples: 1,
    speed_mps: expect.any(Number),
  });
  expect(first!.speed_mps).toBeCloseTo(0.35 * (16.61 / 3) + 0.65 * 5, 2);
  expect((await send(-3, 0.00042, 0)).statusCode).toBe(200);
  const [second] = await locations();
  expect(second).toMatchObject({ speed_samples: 2 });
  expect(second!.speed_mps).toBeCloseTo(
    0.35 * (29.9 / 3) + 0.65 * first!.speed_mps!,
    2,
  );
  for (const seconds of [-3, -4, -20]) {
    expect((await send(seconds, 1, 1)).statusCode).toBe(409);
    expect(await locations()).toEqual([second]);
  }
  for (const [seconds, offset] of [
    [0, 0.000425],
    [2.4, 0.000425],
  ] as const) {
    expect((await send(seconds, offset, 1)).statusCode).toBe(200);
    expect(await locations()).toMatchObject([
      {
        movement_at: second!.movement_at,
        speed_mps: second!.speed_mps,
        speed_samples: 2,
      },
    ]);
  }
  expect((await send(4.5, 0.01, 0)).statusCode).toBe(200);
  expect(await locations()).toMatchObject([
    { lat: pickup.lat + 0.01, speed_mps: null, speed_samples: 0 },
  ]);
});

it('starts a fresh speed window after a long gap and after changing timestamp source', async () => {
  const now = await clock();
  await db
    .insertInto('rider_locations')
    .values({
      rider_id: rider.id,
      position: sql`ST_Point(72.5714, 23.0225, 4326)::geography`,
      received_at: new Date(now - 65_000),
      observed_at: new Date(now - 65_000),
      movement_at: new Date(now - 65_000),
      speed_mps: 9,
      speed_samples: 2,
    })
    .execute();
  expect(
    (
      await ping(rider, {
        ...pickup,
        observed_at: new Date(now - 4000).toISOString(),
      })
    ).statusCode,
  ).toBe(200);
  expect(await locations()).toMatchObject([
    { speed_mps: null, speed_samples: 0 },
  ]);
  expect(
    (
      await ping(rider, {
        ...pickup,
        lat: pickup.lat + 0.00015,
        observed_at: new Date(now - 1000).toISOString(),
      })
    ).statusCode,
  ).toBe(200);
  const [moving] = await locations();
  expect(moving).toMatchObject({ speed_samples: 1 });
  expect((await ping(rider)).statusCode).toBe(200);
  const [saved] = await locations();
  expect(saved).toMatchObject({
    speed_mps: null,
    speed_samples: 0,
    observed_at: null,
    movement_at: moving!.movement_at,
  });
});

it('moves distinct riders through both pools while searches read committed points', async () => {
  const actors = (await provision(24)).riders;
  async function move(lat: number) {
    const writes = await Promise.all(
      actors.map((actor, i) =>
        ping(actor, { ...pickup, lat }, actor.id, i % 2),
      ),
    );
    expect(writes.every((r) => r.statusCode === 200)).toBe(true);
  }
  const query = { ...search, limit: 100 };
  await move(pickup.lat);
  expect(await findNearbyRiders(db, query)).toHaveLength(24);
  const [, reads] = await Promise.all([
    move(0),
    Promise.all(Array.from({ length: 10 }, () => findNearbyRiders(db, query))),
  ]);
  for (const rows of reads) {
    expect(new Set(rows.map((r) => r.rider_id)).size).toBe(rows.length);
    expect(rows.every((r) => r.distance_meters === 0)).toBe(true);
  }
  expect(await findNearbyRiders(db, query)).toEqual([]);
  expect(await locations()).toHaveLength(24);
});
