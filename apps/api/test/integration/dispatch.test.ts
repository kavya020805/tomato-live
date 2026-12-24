import { setTimeout as wait } from 'node:timers/promises';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { reconcile } from '../../scripts/reconcile.ts';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDatabase } from '../../src/db/database.ts';
import { createMigrator, migrateToLatest } from '../../src/db/migrations.ts';
import { processOne } from '../../src/dispatch/process.ts';
import { startWorker } from '../../src/dispatch/worker.ts';
import { issueToken } from '../../src/identity/auth.ts';
import { createLogger } from '../../src/logger.ts';
import { transitionOrder } from '../../src/orders/service.ts';
import { testEnv } from '../support/config.ts';
import { readyOrders, seedDispatch } from '../support/dispatch.ts';
import { postgisImage } from './postgis-image.ts';

type Db = ReturnType<typeof openDatabase>;
let container: StartedPostgreSqlContainer,
  db: Db,
  other: Db,
  app: ReturnType<typeof createApp>;
const log = createLogger('silent');
const tick = (pool = db) => processOne(pool, 3000);
const reset = () => sql`TRUNCATE actors CASCADE`.execute(db);
const due = () =>
  sql`UPDATE dispatch_requests SET next_attempt_at = statement_timestamp() WHERE invalidated_at IS NULL`.execute(
    db,
  );
async function expire() {
  await sql`UPDATE dispatch_offers SET created_at=created_at-interval '30 seconds', expires_at=expires_at-interval '30 seconds' WHERE state='PENDING'`.execute(
    db,
  );
  await due();
}
async function history() {
  return (
    await sql<{
      rider_id: string;
      order_id: string;
      offer_id: string;
      state: string;
      slot: number;
      slot_limit: number | null;
      exact: boolean;
    }>`
    SELECT *,expires_at-created_at=interval '30 seconds' AS exact FROM dispatch_offers ORDER BY created_at,offer_id`.execute(
      db,
    )
  ).rows;
}
function get(id: string, token?: string) {
  return app.inject({
    method: 'GET',
    url: '/api/riders/' + id + '/offers',
    headers: token ? { authorization: 'Bearer ' + token } : {},
  });
}
function riderToken(id: string) {
  return issueToken(app.jwt, { id, role: 'RIDER' });
}
beforeAll(async () => {
  container = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  const url = container.getConnectionUri();
  db = openDatabase(url, log);
  other = openDatabase(url, log);
  app = createApp(
    loadConfig({ ...testEnv, DATABASE_URL: url, LOG_LEVEL: 'silent' }),
  );
  await app.ready();
  expect(
    (await createMigrator(db).migrateTo('0005_rider_locations')).error,
  ).toBeUndefined();
  await seedDispatch(db, 1);
  const [id] = await readyOrders(db);
  expect((await migrateToLatest(db)).results).toEqual([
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
  ]);
  expect(await migrateToLatest(db)).toEqual({ results: [] });
  expect(await tick(other)).toBe('offered');
  expect((await history())[0]?.order_id).toBe(id);
});
beforeEach(async () => {
  await reset();
});
afterAll(async () => {
  try {
    await Promise.all([app?.close(), db?.destroy(), other?.destroy()]);
  } finally {
    await container?.stop();
  }
});

it('locks one order across pools and shows exact self-only JSON in creation order', async () => {
  const {
    riders: [a, b],
  } = await seedDispatch(db, 2);
  await readyOrders(db);
  const results = await Promise.all([tick(), tick(other), tick(), tick(other)]);
  expect(results.filter((r) => r === 'offered')).toHaveLength(1);
  expect(await history()).toHaveLength(1);
  await readyOrders(db);
  expect(await tick()).toBe('offered');
  const rows = await history();
  expect(rows.map((r) => [r.rider_id, r.slot, r.exact])).toEqual([
    [a, 1, true],
    [a, 2, true],
  ]);
  const res = await get(a!, riderToken(a!));
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.json()).toEqual({
    offers: rows.map(({ order_id, offer_id }) => ({ order_id, offer_id })),
  });
  expect((await get(b!, riderToken(b!))).json()).toEqual({ offers: [] });
  await due();
  expect(await tick()).toBe('rescheduled');
  expect(await tick()).toBe('rescheduled');
  expect(await tick()).toBe('idle');
  expect(
    (await app.inject('/docs/json')).json().paths['/api/riders/{id}/offers']
      .get,
  ).toBeDefined();
  await expect(
    sql`UPDATE rider_profiles SET capacity=1`.execute(db),
  ).rejects.toMatchObject({ code: '23514' });
});

it('denies invalid identity, impersonation, disabled accounts and malformed UUIDs', async () => {
  const {
    riders: [a, b],
    admin,
    customer,
  } = await seedDispatch(db, 2);
  const restaurant = await db
    .selectFrom('restaurant_profiles')
    .select('actor_id')
    .executeTakeFirstOrThrow();
  for (const [id, token, status] of [
    [a!, undefined, 401],
    [a!, 'invalid', 401],
    [a!, riderToken(b!), 403],
    [a!, issueToken(app.jwt, admin), 403],
    [a!, issueToken(app.jwt, { id: customer, role: 'CUSTOMER' }), 403],
    [
      a!,
      issueToken(app.jwt, { id: restaurant.actor_id, role: 'RESTAURANT' }),
      403,
    ],
    ['bad', riderToken(a!), 400],
  ] as const) {
    const reply = await get(id, token);
    expect(reply.statusCode).toBe(status);
    expect(reply.json().error.request_id).toBe(reply.headers['x-request-id']);
  }
  await sql`UPDATE actors SET active=false WHERE role='RIDER'`.execute(db);
  expect((await get(a!, riderToken(a!))).statusCode).toBe(401);
});

it.each(['PLACED', 'ACCEPTED', 'CANCELLED', 'DELIVERED', 'unpaid'])(
  'ignores a stray request for %s and filters an invalidated order',
  async (state) => {
    const {
      riders: [a],
    } = await seedDispatch(db, 1);
    await readyOrders(db, 2);
    await tick();
    if (state === 'unpaid')
      await sql`UPDATE orders SET payment_status='PENDING'`.execute(db);
    else await sql`UPDATE orders SET status=${state}`.execute(db);
    expect(await tick()).toBe('idle');
    expect((await get(a!, riderToken(a!))).json()).toEqual({ offers: [] });
    expect(await history()).toHaveLength(1);
  },
);

it('excludes absent, disabled, distant and exactly stale riders, then wakes the oldest due request', async () => {
  const {
    riders: [a, b, c, d],
  } = await seedDispatch(db, 4);
  await sql`DELETE FROM rider_locations WHERE rider_id=${a}`.execute(db);
  await sql`UPDATE actors SET active=false WHERE id=${b}`.execute(db);
  await sql`UPDATE rider_locations SET received_at=statement_timestamp()-interval '60 seconds' WHERE rider_id=${c}`.execute(
    db,
  );
  const [first] = await readyOrders(db);
  await sql`UPDATE rider_locations SET position=(SELECT delivery_location FROM orders LIMIT 1) WHERE rider_id=${d}`.execute(
    db,
  );
  expect(await tick()).toBe('unavailable');
  expect(await tick()).toBe('idle');
  await sql`UPDATE rider_locations SET received_at=statement_timestamp() WHERE rider_id=${c}`.execute(
    db,
  );
  await wait(510);
  await readyOrders(db, 5);
  expect(await tick()).toBe('offered');
  expect(await history()).toMatchObject([{ rider_id: c, order_id: first }]);
});

it('breaks distance ties by UUID and rotates after expiration, retaining history', async () => {
  const {
    riders: [a, b],
  } = await seedDispatch(db, 2, 1);
  await sql`UPDATE rider_locations SET position=(SELECT pickup_location FROM restaurant_profiles)`.execute(
    db,
  );
  await readyOrders(db);
  expect(await tick()).toBe('offered');
  await expire();
  expect((await get(a!, riderToken(a!))).json()).toEqual({ offers: [] });
  expect(await tick(other)).toBe('expired');
  expect(await tick()).toBe('offered');
  expect(await history()).toMatchObject([
    { rider_id: a, state: 'EXPIRED', slot_limit: null },
    { rider_id: b, state: 'PENDING' },
  ]);
  await expire();
  expect(await tick()).toBe('expired');
  expect(await tick()).toBe('unavailable');
  await sql`UPDATE dispatch_offers SET created_at=created_at-interval '31 seconds',expires_at=expires_at-interval '31 seconds'`.execute(
    db,
  );
  await due();
  expect(await tick()).toBe('offered');
  expect((await history()).at(-1)?.rider_id).toBe(a);
});

it('finds rider 101 past a hundred full profiles', async () => {
  const { riders } = await seedDispatch(db, 101, 1);
  await readyOrders(db, 101);
  for (let i = 0; i < 101; i++) expect(await tick()).toBe('offered');
  expect((await history()).map((r) => r.rider_id)).toEqual(riders);
});

it('rechecks the final slot after a shared candidate race and retains every loser', async () => {
  const { admin } = await seedDispatch(db, 1, 2);
  const [held] = await readyOrders(db);
  expect(await tick()).toBe('offered');
  await readyOrders(db, 12);
  let race: Promise<string[]> | undefined;
  await db.transaction().execute(async (tx) => {
    await sql`SELECT FROM rider_profiles FOR UPDATE`.execute(tx);
    race = Promise.all(
      Array.from({ length: 12 }, (_, i) => tick(i % 2 ? db : other)),
    );
    await waitForBlock(4);
  });
  const outcomes = await race!;
  expect(outcomes.filter((x) => x === 'offered')).toHaveLength(1);
  expect(
    outcomes.filter((x) => x === 'contended').length,
  ).toBeGreaterThanOrEqual(3);
  expect((await history()).map((o) => o.slot)).toEqual([1, 2]);
  expect(
    (
      await sql`SELECT FROM dispatch_requests q WHERE NOT EXISTS
    (SELECT FROM dispatch_offers d WHERE d.order_id=q.order_id)
    AND q.invalidated_at IS NULL AND q.assigned_at IS NULL AND isfinite(q.next_attempt_at)`.execute(
        db,
      )
    ).rows,
  ).toHaveLength(11);
  await transitionOrder(
    db,
    held!,
    { ...admin, active: true, created_at: new Date() },
    'CANCELLED',
    'Free slot',
  );
  await wait(550);
  expect(await tick(other)).toBe('offered');
  expect((await history()).map((o) => o.slot_limit)).toEqual([null, 2, 2]);
});

it('prefers a new arrival after all prior riders timed out and cooled down', async () => {
  const {
    riders: [a, b, c],
  } = await seedDispatch(db, 3, 1);
  await sql`UPDATE actors SET active=false WHERE id=${c}`.execute(db);
  await readyOrders(db);
  for (const rider of [a, b]) {
    expect(await tick()).toBe('offered');
    expect((await history()).find((o) => o.state === 'PENDING')?.rider_id).toBe(
      rider,
    );
    await expire();
    expect(await tick(other)).toBe('expired');
  }
  expect(await tick()).toBe('unavailable');
  await sql`UPDATE dispatch_offers SET created_at=created_at-interval '31 seconds',
    expires_at=expires_at-interval '31 seconds'`.execute(db);
  await sql`UPDATE actors SET active=true WHERE id=${c}`.execute(db);
  await due();
  expect(await tick(other)).toBe('offered');
  expect((await history()).find((o) => o.state === 'PENDING')?.rider_id).toBe(
    c,
  );
});
async function waitForBlock(minimum = 1) {
  for (let i = 0; i < 80; i++) {
    const { rows } =
      await sql`SELECT FROM pg_stat_activity WHERE datname=current_database()
      AND wait_event_type='Lock' AND query LIKE '%rider_profiles%'`.execute(db);
    if (rows.length >= minimum) return;
    await wait(10);
  }
  throw new Error('No profile wait observed');
}

it.each(['moved', 'stale', 'disabled'])(
  'rejects a %s candidate after a capacity lock wait',
  async (change) => {
    await seedDispatch(db, 1);
    await readyOrders(db);
    let pending: ReturnType<typeof tick> | undefined;
    await db.transaction().execute(async (tx) => {
      await sql`SELECT FROM rider_profiles FOR UPDATE`.execute(tx);
      pending = tick(other);
      await waitForBlock();
      if (change === 'moved')
        await sql`UPDATE rider_locations SET position=(SELECT delivery_location FROM orders)`.execute(
          tx,
        );
      if (change === 'stale')
        await sql`UPDATE rider_locations SET received_at=statement_timestamp()-interval '60 seconds'`.execute(
          tx,
        );
      if (change === 'disabled')
        await sql`UPDATE actors SET active=false WHERE role='RIDER'`.execute(
          tx,
        );
    });
    expect(await pending).toBe('contended');
    expect(await history()).toEqual([]);
  },
);

it('serializes cancellation behind a blocked reservation and reuses its slot', async () => {
  const { admin } = await seedDispatch(db, 1, 1);
  const [id] = await readyOrders(db);
  let pending: ReturnType<typeof tick> | undefined;
  let cancelled: ReturnType<typeof transitionOrder> | undefined;
  await db.transaction().execute(async (tx) => {
    await sql`SELECT FROM rider_profiles FOR UPDATE`.execute(tx);
    pending = tick(other);
    await waitForBlock();
    cancelled = transitionOrder(
      db,
      id!,
      { ...admin, active: true, created_at: new Date() },
      'CANCELLED',
      'Closed',
    );
    expect(await tick()).toBe('idle');
  });
  expect(await pending).toBe('offered');
  expect(await cancelled).toMatchObject({
    refund_required: true,
    payment_status: 'SUCCEEDED',
  });
  expect(await history()).toMatchObject([
    { state: 'CANCELLED', slot_limit: null },
  ]);
  expect(await tick(other)).toBe('idle');
  await readyOrders(db);
  expect(await tick()).toBe('offered');
});

it.each([false, true])(
  'cancellation races with due work (expiry %s)',
  async (expired) => {
    const { admin } = await seedDispatch(db, 1, 1);
    const [id] = await readyOrders(db);
    if (expired) {
      await tick();
      await expire();
    }
    await Promise.all([
      tick(other),
      transitionOrder(
        db,
        id!,
        { ...admin, active: true, created_at: new Date() },
        'CANCELLED',
        'Closed',
      ),
    ]);
    expect(await tick(other)).toBe('idle');
    const rows = await history();
    expect(
      rows.every((r) => r.slot_limit === null && r.state !== 'PENDING'),
    ).toBe(true);
    expect(rows.length).toBeLessThanOrEqual(1);
    expect(
      (
        await db
          .selectFrom('dispatch_requests')
          .select('invalidated_at')
          .executeTakeFirstOrThrow()
      ).invalidated_at,
    ).not.toBeNull();
  },
);

it.each(['selection', 'insert', 'reserved', 'commit'])(
  'rolls back at %s and retries once from another pool',
  async (step) => {
    await seedDispatch(db, 1, 1);
    await readyOrders(db);
    await sql`CREATE OR REPLACE FUNCTION reject_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'test rollback'; END $$`.execute(db);
    const triggers = {
      selection: sql`CREATE TRIGGER fail BEFORE INSERT ON dispatch_offers FOR EACH STATEMENT EXECUTE FUNCTION reject_dispatch()`,
      insert: sql`CREATE TRIGGER fail BEFORE INSERT ON dispatch_offers FOR EACH ROW EXECUTE FUNCTION reject_dispatch()`,
      reserved: sql`CREATE TRIGGER fail AFTER INSERT ON dispatch_offers FOR EACH ROW EXECUTE FUNCTION reject_dispatch()`,
      commit: sql`CREATE CONSTRAINT TRIGGER fail AFTER INSERT ON dispatch_offers DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_dispatch()`,
    };
    await triggers[step as keyof typeof triggers].execute(db);
    try {
      await expect(tick()).rejects.toMatchObject({ code: 'P0001' });
    } finally {
      await sql`DROP TRIGGER fail ON dispatch_offers`.execute(db);
    }
    expect(await history()).toEqual([]);
    expect(await tick(other)).toBe('offered');
    expect(await tick()).toBe('idle');
    expect(await history()).toHaveLength(1);
  },
);

it.each([
  [1, 100],
  [100, 300],
])(
  'two workers fill exactly two slots each across %i riders and %i jobs',
  async (riders, jobs) => {
    await seedDispatch(db, riders, 2, 10);
    await readyOrders(db, jobs);
    const errors: string[] = [];
    const logger = createLogger('error', {
      write: (line) => errors.push(line),
    });
    const config = {
      batching: null,
      enabled: true,
      concurrency: 2,
      radius: 3000,
      pollMs: 50,
    };
    const workers = [db, other].map((pool) =>
      startWorker(pool, config, logger),
    );
    try {
      for (let i = 0; i < 300; i++) {
        const result = await sql<{
          remaining: number;
        }>`SELECT count(*)::int AS remaining FROM dispatch_requests
        WHERE misses=0 AND next_attempt_at < statement_timestamp()+ interval '5 seconds'`.execute(
          db,
        );
        if (result.rows[0]?.remaining === 0 || errors.length) break;
        await wait(50);
      }
    } finally {
      await Promise.all(workers.map((w) => w.stop()));
    }
    expect(errors).toEqual([]);
    const rows = await history();
    expect(rows).toHaveLength(riders * 2);
    expect(new Set(rows.map((r) => r.order_id)).size).toBe(riders * 2);
    expect(new Set(rows.map((r) => r.rider_id + r.slot)).size).toBe(riders * 2);
    expect(
      rows.every(
        (r) => r.slot_limit === 2 && r.state === 'PENDING' && r.slot <= 2,
      ),
    ).toBe(true);
    const requests = await db
      .selectFrom('dispatch_requests')
      .selectAll()
      .where('invalidated_at', 'is', null)
      .execute();
    expect(requests).toHaveLength(jobs);
    expect(requests.filter((r) => r.misses > 0)).toHaveLength(
      jobs - riders * 2,
    );
  },
);
it('recovers a due order when a blocked worker loses its database session', async () => {
  await seedDispatch(db, 1);
  await readyOrders(db);
  await db.transaction().execute(async (tx) => {
    await sql`SELECT FROM rider_profiles FOR UPDATE`.execute(tx);
    const failed = expect(tick(other)).rejects.toThrow();
    await waitForBlock();
    const killed = await sql<{ killed: boolean }>`
      SELECT pg_terminate_backend(pid) AS killed FROM pg_stat_activity
      WHERE datname=current_database() AND wait_event_type='Lock'
        AND query LIKE '%rider_profiles%' AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
    `.execute(tx);
    expect(killed.rows).toEqual([{ killed: true }]);
    await failed;
  });
  expect(await history()).toHaveLength(0);
  expect(await tick()).toBe('offered');
  expect(await history()).toHaveLength(1);
});

it('detects a historical microsecond overlap but permits an exact handoff', async () => {
  await seedDispatch(db, 1, 1);
  const [, next] = await readyOrders(db, 2);
  expect(await tick()).toBe('offered');
  await expire();
  // Make both intervals historical. The live indexes cannot detect this overlap.
  await sql`UPDATE dispatch_offers SET state='EXPIRED',slot_limit=NULL,resolved_at=expires_at`.execute(
    db,
  );
  await sql`INSERT INTO dispatch_offers(order_id,rider_id,attempt,slot,state,created_at,expires_at,resolved_at)
    SELECT ${next},rider_id,1,slot,'CANCELLED',resolved_at,resolved_at+interval '30 seconds',clock_timestamp()
    FROM dispatch_offers`.execute(db);
  const before = await reconcile(db);
  expect(before.violations).toMatchObject({
    historicalSlotOverlaps: 0,
    orphanOffers: 1,
    missingInitial: 2,
  });
  await sql`UPDATE dispatch_offers SET created_at=created_at-interval '1 microsecond',
    expires_at=expires_at-interval '1 microsecond' WHERE order_id=${next}`.execute(
    db,
  );
  expect((await reconcile(db)).violations).toMatchObject({
    historicalSlotOverlaps: 1,
    duplicateSlots: 0,
  });
});

it('rejects conflicting direct writes even without the worker lock protocol', async () => {
  const {
    riders: [rider],
  } = await seedDispatch(db, 1);
  const [first, next] = await readyOrders(db, 2);
  expect(await tick()).toBe('offered');
  function attempt(id: string, slot: number, limit: number) {
    return sql`INSERT INTO dispatch_offers (order_id,rider_id,attempt,slot,slot_limit,created_at,expires_at)
      VALUES (${id},${rider},2,${slot},${limit},statement_timestamp(),statement_timestamp()+ interval '30 seconds')`.execute(
      other,
    );
  }
  await expect(attempt(first!, 2, 2)).rejects.toMatchObject({
    constraint: 'dispatch_live_order',
  });
  await expect(attempt(next!, 1, 2)).rejects.toMatchObject({
    constraint: 'dispatch_live_slot',
  });
  await expect(attempt(next!, 3, 2)).rejects.toMatchObject({ code: '23514' });
  await expect(attempt(next!, 3, 3)).rejects.toMatchObject({ code: '23503' });
  expect(await history()).toHaveLength(1);
});
