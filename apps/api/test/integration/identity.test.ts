import { randomBytes, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { createDatabase, type AppDatabase } from '../../src/db/database.ts';
import { createMigrator, migrateToLatest } from '../../src/db/migrations.ts';
import {
  authenticate,
  requireOwner,
  requireRoles,
} from '../../src/identity/auth.ts';
import { seedDemoAccounts } from '../../src/identity/demo-accounts.ts';
import { geography } from '../../src/identity/actors.ts';
import { provisionActors } from '../../src/identity/evaluation.ts';
import { roles, type Role, type SafeActor } from '../../src/identity/model.ts';
import { createLogger } from '../../src/logger.ts';
import { testEnv } from '../support/config.ts';
import { postgisImage } from './postgis-image.ts';

const demo = Object.fromEntries(
  roles.map((role) => [
    `DEMO_${role}_PASSWORD`,
    randomBytes(24).toString('base64url'),
  ]),
);
const near = { lat: 23.0225, lng: 72.5714 };
const small = {
  riders: 1,
  restaurants: 1,
  customers: 1,
  near,
  rider_capacity: 2,
};
type Login = { access_token: string; actor: SafeActor };
type EvalActor = { id: string; token: string };
type Provisioned = {
  riders: (EvalActor & { capacity: number })[];
  restaurants: EvalActor[];
  customers: EvalActor[];
};

describe('Phase 1 identity with real PostgreSQL and PostGIS', () => {
  let started: StartedPostgreSqlContainer | undefined;
  let app: ReturnType<typeof createApp> | undefined;
  let database: AppDatabase;
  let db: AppDatabase['db'];
  let migrationNames: (string | undefined)[] = [];
  let accounts: Map<Role, Login>;
  const logs: string[] = [];
  const logger = createLogger('info', { write: (line) => logs.push(line) });

  function login(role: Role, address = '127.0.0.1') {
    return server().inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: address,
      payload: {
        login: ` Demo-${role} `,
        password: demo[`DEMO_${role}_PASSWORD`],
      },
    });
  }

  function server() {
    if (!app) throw new Error('Application fixture has not started');
    return app;
  }

  function bearer(token: string) {
    return { authorization: `Bearer ${token}` };
  }

  function self(token: string) {
    return server().inject({ url: '/api/auth/me', headers: bearer(token) });
  }

  function evaluate(payload: Record<string, unknown>) {
    return server().inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload,
    });
  }

  async function evaluationCount() {
    const { count } = await db
      .selectFrom('actors')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('eval_batch_id', 'is not', null)
      .executeTakeFirstOrThrow();
    return Number(count);
  }

  beforeAll(async () => {
    started = await new PostgreSqlContainer(postgisImage)
      .withPlatform('linux/amd64')
      .start();
    const config = loadConfig({
      ...testEnv,
      DATABASE_URL: started.getConnectionUri(),
      ENABLE_EVAL_ENDPOINTS: 'true',
    });
    database = createDatabase(config.databaseUrl, logger);
    db = database.db;
    const first = await createMigrator(db).migrateTo('0001_postgis');
    if (first.error) throw first.error;
    const before = await sql<{
      identity_exists: boolean;
    }>`SELECT to_regclass('actors') IS NOT NULL AS identity_exists`.execute(db);
    expect(before.rows[0]?.identity_exists).toBe(false);
    const upgraded = await migrateToLatest(db);
    if (upgraded.error) throw upgraded.error;
    migrationNames = [
      first.results?.[0]?.migrationName,
      ...(upgraded.results ?? []).map((result) => result.migrationName),
    ];

    expect(await seedDemoAccounts(db, demo)).toBe(4);
    app = createApp(config, { database, logger });
    const auth = authenticate(db);
    for (const role of roles) {
      app.get(
        `/test/role/${role}`,
        { onRequest: auth, preHandler: requireRoles(role) },
        async () => ({ ok: true }),
      );
    }
    app.get(
      '/test/owner-only',
      { onRequest: auth },
      async (request, reply) =>
        requireOwner(
          request,
          reply,
          accounts.get('CUSTOMER')?.actor.id ?? '',
        ) ?? { ok: true },
    );

    accounts = new Map();
    for (const role of roles) {
      const response = await login(role);
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      const account = response.json<Login>();
      expect(Object.keys(account).sort()).toEqual(['access_token', 'actor']);
      expect(account.actor.role).toBe(role);
      accounts.set(role, account);
    }
  });

  afterAll(async () => {
    try {
      if (app) await app.close();
      else await database?.close();
    } finally {
      await started?.stop();
    }
  });

  function account(role: Role) {
    const entry = accounts.get(role);
    if (!entry) throw new Error('Demo account fixture is missing');
    return entry;
  }

  it('upgrades a Phase 0 database, reruns cleanly, and persists the four demo roles once', async () => {
    expect(migrationNames).toEqual([
      '0001_postgis',
      '0002_identity',
      '0003_orders',
      '0004_payments',
      '0005_rider_locations',
      '0006_dispatch',
      '0007_assignments',
      '0008_tracking',
      '0009_eta',
      '0010_batching',
      '0011_route_tracking',
      '0012_rate_limits',
      '0013_demo_sessions',
      '0014_ai_reservations',
    ]);
    expect(await migrateToLatest(db)).toEqual({ results: [] });
    const replacement = Object.fromEntries(
      roles.map((role) => [
        `DEMO_${role}_PASSWORD`,
        randomBytes(24).toString('base64url'),
      ]),
    );
    expect(await seedDemoAccounts(db, replacement)).toBe(0);
    await expect(
      seedDemoAccounts(db, { ...demo, NODE_ENV: 'production' }),
    ).rejects.toThrow(/production mode/);
    const counts = await sql`
      SELECT (SELECT count(*)::int FROM actors) AS actors,
        (SELECT count(*)::int FROM rider_profiles) AS riders,
        (SELECT count(*)::int FROM restaurant_profiles) AS restaurants,
        (SELECT count(*)::int FROM customer_profiles) AS customers,
        (SELECT count(*)::int FROM auth_credentials) AS credentials
    `.execute(db);
    expect(counts.rows).toEqual([
      { actors: 4, riders: 1, restaurants: 1, customers: 1, credentials: 4 },
    ]);
    const result = await login('ADMIN');
    expect(result.statusCode).toBe(200);
    expect(result.json<Login>().actor.id).toBe(account('ADMIN').actor.id);
  });

  it('enforces role, capacity, foreign keys, and normalized unique credentials in PostgreSQL', async () => {
    const rider = account('RIDER').actor.id;
    const customer = account('CUSTOMER').actor.id;
    const admin = account('ADMIN').actor.id;
    await expect(
      sql`INSERT INTO actors (id, role) VALUES (${randomUUID()}, 'DISPATCHER')`.execute(
        db,
      ),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db
        .insertInto('rider_profiles')
        .values({ actor_id: randomUUID(), capacity: 2 })
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      db
        .insertInto('rider_profiles')
        .values({ actor_id: customer, capacity: 2 })
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });
    for (const capacity of [0, 101]) {
      await expect(
        db
          .updateTable('rider_profiles')
          .set({ capacity })
          .where('actor_id', '=', rider)
          .execute(),
      ).rejects.toMatchObject({ code: '23514' });
    }
    await expect(
      db
        .updateTable('actors')
        .set({ role: 'ADMIN' })
        .where('id', '=', rider)
        .execute(),
    ).rejects.toMatchObject({ code: '23503' });
    await expect(
      db
        .updateTable('actors')
        .set({ eval_batch_id: randomUUID() })
        .where('id', '=', admin)
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
    for (const [identifier, code] of [
      ['demo-rider', '23505'],
      ['Demo-Rider', '23514'],
    ]) {
      await expect(
        db
          .updateTable('auth_credentials')
          .set({ login_identifier: identifier! })
          .where('actor_id', '=', customer)
          .execute(),
      ).rejects.toMatchObject({ code });
    }
  });

  it('shares the app-owned pool with identity and leaves no sessions on shutdown', async () => {
    const url = new URL(started!.getConnectionUri());
    url.searchParams.set('application_name', 'phase1-lifecycle');
    const config = loadConfig({
      ...testEnv,
      DATABASE_URL: url.toString(),
      LOG_LEVEL: 'silent',
    });
    const isolated = createDatabase(config.databaseUrl, createLogger('silent'));
    const instance = createApp(config, { database: isolated });
    const sessions = async () => {
      const result = await sql<{ count: number }>`
        SELECT count(*)::int AS count FROM pg_stat_activity
        WHERE application_name = 'phase1-lifecycle'
      `.execute(db);
      return result.rows[0]?.count;
    };
    try {
      expect((await instance.inject('/ready')).statusCode).toBe(200);
      expect(
        (
          await instance.inject({
            url: '/api/auth/me',
            headers: bearer(account('ADMIN').access_token),
          })
        ).statusCode,
      ).toBe(200);
      expect(await sessions()).toBe(1);
    } finally {
      await instance.close();
    }
    await expect(sql`SELECT 1`.execute(isolated.db)).rejects.toThrow(
      /destroyed/i,
    );
    await expect.poll(sessions).toBe(0);
    expect((await server().inject('/ready')).statusCode).toBe(200);
  });

  it('rejects wrong, unknown and inactive credentials uniformly', async () => {
    const id = account('CUSTOMER').actor.id;
    const wrong = randomBytes(24).toString('base64url');
    await db
      .updateTable('actors')
      .set({ active: false })
      .where('id', '=', id)
      .execute();
    try {
      const inactive = await login('CUSTOMER', '127.0.0.2');
      const results = [inactive];
      for (const identifier of ['demo-admin', 'unknown-fixture']) {
        results.push(
          await server().inject({
            method: 'POST',
            url: '/api/auth/login',
            remoteAddress: '127.0.0.2',
            payload: { login: identifier, password: wrong },
          }),
        );
      }
      for (const response of results) {
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({
          error: {
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid login credentials.',
            request_id: response.headers['x-request-id'],
          },
        });
      }
      expect((await self(account('CUSTOMER').access_token)).statusCode).toBe(
        401,
      );
    } finally {
      await db
        .updateTable('actors')
        .set({ active: true })
        .where('id', '=', id)
        .execute();
    }
  });

  it('validates login input strictly and limits attempts on the login route only', async () => {
    for (const payload of [
      { login: 1, password: 'unused' },
      { login: 'demo-admin', password: 42 },
      { login: 'demo-admin', password: 'a'.repeat(129) },
      { login: 'demo-admin', password: 'unused', role: 'ADMIN' },
    ]) {
      const response = await server().inject({
        method: 'POST',
        url: '/api/auth/login',
        payload,
        remoteAddress: '127.0.0.3',
      });
      expect(response.statusCode).toBe(400);
    }
    for (let attempt = 0; attempt < 10; attempt++) {
      const response = await login('CUSTOMER', '127.0.0.4');
      expect(response.statusCode).toBe(200);
    }
    const limited = await login('CUSTOMER', '127.0.0.4');
    expect(limited.statusCode).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
    expect(limited.json()).toMatchObject({
      error: { code: 'TOO_MANY_REQUESTS' },
    });
    expect(
      (await server().inject({ url: '/health', remoteAddress: '127.0.0.4' }))
        .statusCode,
    ).toBe(200);
  });

  it('rejects absent, malformed, expired and untrustworthy bearer tokens with one 401 envelope', async () => {
    const { actor, access_token } = account('RIDER');
    const claims = { sub: actor.id, role: actor.role };
    const jwt = server().jwt;
    const invalid = [
      'malformed.fixture',
      jwt.sign(
        { ...claims, iat: Math.floor(Date.now() / 1000) - 600 },
        { expiresIn: '1s' },
      ),
      jwt.sign(claims, { key: randomBytes(32) }),
      jwt.sign(claims, { algorithm: 'HS384' }),
      jwt.sign(claims, { iss: 'untrusted-issuer' }),
      jwt.sign(claims, { aud: 'untrusted-audience' }),
      jwt.sign({ ...claims, role: 'DISPATCHER' }),
      jwt.sign({ ...claims, role: 'ADMIN' }),
      jwt.sign({ ...claims, sub: randomUUID() }),
      jwt.sign({ ...claims, sub: 'not-a-uuid' }),
      jwt.sign({ sub: claims.sub }),
      jwt.sign(claims, { expiresIn: 0 }),
    ];
    const responses = [
      await server().inject('/api/auth/me'),
      await server().inject(`/api/auth/me?token=${access_token}`),
      await server().inject({
        url: '/api/auth/me',
        headers: { authorization: `Basic ${access_token}` },
      }),
    ];
    for (const token of invalid) responses.push(await self(token));
    for (const response of responses) {
      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toBe('Bearer');
      expect(response.json()).toEqual({
        error: {
          code: 'UNAUTHENTICATED',
          message: 'A valid bearer token is required.',
          request_id: response.headers['x-request-id'],
        },
      });
    }
  });

  it('returns safe identity fields and enforces actor ownership and scoped admin access', async () => {
    const other = await evaluate(small);
    expect(other.statusCode).toBe(200);
    const fixtures = other.json<Provisioned>();
    const customer = account('CUSTOMER');
    const me = await self(customer.access_token);
    expect(me.statusCode).toBe(200);
    expect(Object.keys(me.json<SafeActor>()).sort()).toEqual([
      'active',
      'created_at',
      'id',
      'role',
    ]);
    const read = (token: string, id: string) =>
      server().inject({ url: `/api/actors/${id}`, headers: bearer(token) });
    expect(
      (await read(customer.access_token, customer.actor.id.toUpperCase()))
        .statusCode,
    ).toBe(200);
    expect(
      (await read(customer.access_token, fixtures.customers[0]!.id)).statusCode,
    ).toBe(403);
    expect(
      (await read(account('RIDER').access_token, fixtures.riders[0]!.id))
        .statusCode,
    ).toBe(403);
    expect(
      (await read(account('RESTAURANT').access_token, customer.actor.id))
        .statusCode,
    ).toBe(403);
    expect((await read(customer.access_token, randomUUID())).statusCode).toBe(
      403,
    );
    const admin = account('ADMIN');
    const adminRead = await read(admin.access_token, customer.actor.id);
    expect(adminRead.statusCode).toBe(200);
    expect(Object.keys(adminRead.json<SafeActor>()).sort()).toEqual([
      'active',
      'created_at',
      'id',
      'role',
    ]);
    expect((await read(admin.access_token, randomUUID())).statusCode).toBe(404);
    expect((await read(admin.access_token, 'invalid')).statusCode).toBe(400);
    expect(
      (
        await server().inject({
          url: '/test/owner-only',
          headers: bearer(admin.access_token),
        })
      ).statusCode,
    ).toBe(403);
    const hash = await db
      .selectFrom('auth_credentials')
      .select('password_hash')
      .where('actor_id', '=', customer.actor.id)
      .executeTakeFirstOrThrow();
    const log = logs.join('');
    expect(
      log.includes(customer.access_token) ||
        log.includes(hash.password_hash) ||
        log.includes(demo.DEMO_CUSTOMER_PASSWORD ?? '') ||
        log.includes(fixtures.riders[0]!.token),
    ).toBe(false);
  });

  it('applies explicit role allowlists to every supported role', async () => {
    for (const role of roles) {
      for (const allowed of roles) {
        const response = await server().inject({
          url: `/test/role/${allowed}`,
          headers: bearer(account(role).access_token),
        });
        expect(response.statusCode).toBe(role === allowed ? 200 : 403);
      }
    }
  });

  it('omits the evaluator route and OpenAPI tag when disabled', async () => {
    const disabled = createApp(loadConfig({ ...testEnv, LOG_LEVEL: 'silent' }));
    try {
      const response = await disabled.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: small,
      });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({ error: { code: 'NOT_FOUND' } });
      const { paths } = (await disabled.inject('/docs/json')).json<{
        paths: object;
      }>();
      expect(paths).not.toHaveProperty('/api/eval/actors');
    } finally {
      await disabled.close();
    }
  });

  it('rejects invalid evaluator requests before creating any actors', async () => {
    const before = await evaluationCount();
    for (const payload of [
      { riders: -1 },
      { restaurants: 1.5 },
      { customers: 751 },
      { riders: 251 },
      { restaurants: 101 },
      { riders: 250, restaurants: 100, customers: 750 },
      { riders: 0, restaurants: 0, customers: 0 },
      { rider_capacity: 0 },
      { rider_capacity: 101 },
      { rider_capacity: 2.5 },
      { near: { ...near, lat: -91 } },
      { near: { ...near, lng: 181 } },
      { near: { ...near, alt: 100 } },
      { near: { ...near, lng: '72.5714' } },
      { riders: '1' },
      { customers: true },
      { restaurants: [1] },
      { active: true },
      { role: 'ADMIN' },
      { id: randomUUID() },
      { password_hash: 'unexpected' },
    ]) {
      const response = await evaluate({ ...small, ...payload });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({
        error: { code: 'VALIDATION_ERROR' },
      });
    }
    const raw = await server().inject({
      method: 'POST',
      url: '/api/eval/actors',
      headers: {
        'content-type': 'application/json',
      },
      payload: '{"riders":NaN}',
    });
    expect(raw.statusCode).toBe(400);
    expect(await evaluationCount()).toBe(before);
  });

  it('projects nearby geography in longitude/latitude order across the antimeridian and near a pole', async () => {
    for (const [origin, random, distance] of [
      [near, () => 0, 0],
      [{ lat: 0, lng: 179.999 }, () => 0.25, 500],
      [{ lat: 89.999, lng: -179.999 }, () => 0.9, 1_000 * Math.sqrt(0.9)],
    ] as const) {
      const result = await provisionActors(
        db,
        { ...small, near: origin },
        () => 'fixture',
        random,
      );
      const geo = await sql<{
        x: number;
        y: number;
        distance: number;
        srid: number;
      }>`
        SELECT ST_X(point::geometry) AS x, ST_Y(point::geometry) AS y,
          ST_Distance(point, ${geography(origin)}) AS distance, ST_SRID(point::geometry) AS srid
        FROM (
          SELECT pickup_location AS point FROM restaurant_profiles WHERE actor_id = ${result.restaurants[0]!.id}
          UNION ALL
          SELECT default_delivery_location AS point FROM customer_profiles WHERE actor_id = ${result.customers[0]!.id}
        ) AS points
      `.execute(db);
      expect(geo.rows).toHaveLength(2);
      for (const point of geo.rows) {
        expect(point.srid).toBe(4326);
        expect(Math.abs(point.x)).toBeLessThanOrEqual(180);
        expect(Math.abs(point.y)).toBeLessThanOrEqual(90);
        expect(point.distance).toBeCloseTo(distance, 2);
        if (distance === 0) {
          expect(point.x).toBeCloseTo(near.lng, 7);
          expect(point.y).toBeCloseTo(near.lat, 7);
        }
        if (origin.lat === 0) expect(point.x).toBeLessThan(-179.99);
      }
    }
  });

  it('keeps concurrent and repeated calls independent, including rider-only and customer-only calls', async () => {
    const requests = [
      { ...small, restaurants: 0, customers: 0 },
      { ...small, riders: 0, restaurants: 0 },
      small,
      small,
    ];
    const before = await evaluationCount();
    const calls = [
      ...(await Promise.all(requests.map(evaluate))),
      await evaluate(small),
    ];
    expect(calls.map(({ statusCode }) => statusCode)).toEqual([
      200, 200, 200, 200, 200,
    ]);
    const sets = calls.map((response) => response.json<Provisioned>());
    expect(sets[0]?.restaurants.length).toBe(0);
    expect(sets[0]?.customers.length).toBe(0);
    expect(sets[1]?.riders.length).toBe(0);
    const ids = sets.flatMap((set) =>
      [...set.riders, ...set.restaurants, ...set.customers].map(({ id }) => id),
    );
    expect(new Set(ids).size).toBe(11);
    expect(await evaluationCount()).toBe(before + 11);
    const rows = await db
      .selectFrom('actors')
      .select('eval_batch_id')
      .where('id', 'in', ids)
      .execute();
    expect(new Set(rows.map(({ eval_batch_id }) => eval_batch_id)).size).toBe(
      5,
    );
  });

  it('rolls back all actors when a late profile insert or signing fails', async () => {
    const before = await evaluationCount();
    await sql`ALTER TABLE customer_profiles ADD CONSTRAINT fixture_reject_customer CHECK (false) NOT VALID`.execute(
      db,
    );
    try {
      const response = await evaluate(small);
      expect(response.statusCode).toBe(500);
      expect(response.json()).toEqual({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected error occurred.',
          request_id: response.headers['x-request-id'],
        },
      });
      expect(await evaluationCount()).toBe(before);
    } finally {
      await sql`ALTER TABLE customer_profiles DROP CONSTRAINT fixture_reject_customer`.execute(
        db,
      );
    }
    await expect(
      provisionActors(db, small, () => {
        throw new Error('fixture signing failure');
      }),
    ).rejects.toThrow('fixture signing failure');
    expect(await evaluationCount()).toBe(before);
  });

  it('provisions 410 actors in one request and verifies every returned bearer token', async () => {
    const document = (await server().inject('/docs/json')).json<{
      paths: Record<string, { get?: { security: unknown } }>;
    }>();
    expect(document.paths).toHaveProperty('/api/eval/actors');
    expect(document.paths['/api/auth/me']?.get?.security).toEqual([
      { bearerAuth: [] },
    ]);
    const start = performance.now();
    const response = await evaluate({
      ...small,
      riders: 100,
      restaurants: 10,
      customers: 300,
    });
    const elapsedMs = performance.now() - start;
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const result = response.json<Provisioned>();
    expect(Object.keys(result).sort()).toEqual([
      'customers',
      'restaurants',
      'riders',
    ]);
    expect([
      result.riders.length,
      result.restaurants.length,
      result.customers.length,
    ]).toEqual([100, 10, 300]);
    const expected = [
      ...result.riders.map((entry) => ({ entry, role: 'RIDER' })),
      ...result.restaurants.map((entry) => ({ entry, role: 'RESTAURANT' })),
      ...result.customers.map((entry) => ({ entry, role: 'CUSTOMER' })),
    ];
    for (const { entry, role } of expected) {
      expect(Object.keys(entry).sort()).toEqual(
        role === 'RIDER' ? ['capacity', 'id', 'token'] : ['id', 'token'],
      );
    }
    expect(result.riders.every(({ capacity }) => capacity === 2)).toBe(true);
    const first = await db
      .selectFrom('actors')
      .select('eval_batch_id')
      .where('id', '=', result.riders[0]!.id)
      .executeTakeFirstOrThrow();
    const counts = await sql`
      SELECT count(*)::int AS actors, count(r.actor_id)::int AS riders,
        count(p.actor_id)::int AS restaurants, count(c.actor_id)::int AS customers,
        count(ac.actor_id)::int AS credentials, count(*) FILTER (WHERE a.role = 'ADMIN')::int AS admins,
        bool_and(r.capacity = 2) AS capacity_matches
      FROM actors a
      LEFT JOIN rider_profiles r ON a.id = r.actor_id
      LEFT JOIN restaurant_profiles p ON a.id = p.actor_id
      LEFT JOIN customer_profiles c ON a.id = c.actor_id
      LEFT JOIN auth_credentials ac ON a.id = ac.actor_id
      WHERE a.eval_batch_id = ${first.eval_batch_id}
    `.execute(db);
    expect(counts.rows).toEqual([
      {
        actors: 410,
        riders: 100,
        restaurants: 10,
        customers: 300,
        credentials: 0,
        admins: 0,
        capacity_matches: true,
      },
    ]);
    let verified = 0;
    for (let offset = 0; offset < expected.length; offset += 10) {
      await Promise.all(
        expected.slice(offset, offset + 10).map(async ({ entry, role }) => {
          const identity = await self(entry.token);
          expect(identity.statusCode).toBe(200);
          expect(identity.json<SafeActor>()).toMatchObject({
            id: entry.id,
            role,
          });
          verified++;
        }),
      );
    }
    const versions =
      await sql`SELECT current_setting('server_version_num') AS postgres, postgis_lib_version() AS postgis`.execute(
        db,
      );
    const metrics = {
      elapsedMs: Number(elapsedMs.toFixed(2)),
      bytes: Buffer.byteLength(response.body),
      ...(counts.rows[0] as object),
      verified,
      ...(versions.rows[0] as object),
    };
    process.stdout.write(`410-actor smoke ${JSON.stringify(metrics)}\n`);
  });
});
