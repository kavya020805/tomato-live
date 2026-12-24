import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { sql } from 'kysely';
import { seedDemoAccounts } from '../src/identity/demo-accounts.ts';
import { roles } from '../src/identity/model.ts';
import {
  apis,
  batch,
  docker,
  finish,
  launchWorker,
  postgres,
  start,
  until,
  worker,
  type Db,
  type Actor,
} from './bench-stack.ts';
import {
  checkout,
  operations,
  poll,
  request,
  riderPath,
  transition,
  type Offer,
} from './reliability-http.ts';
import { reconcile } from './reconcile.ts';

const [scenario, rawSeed, mode] = process.argv.slice(2);
const seed = Number(rawSeed);
const enabled = mode === 'on',
  smoke = scenario === 'smoke',
  stream = scenario === 'stream',
  balanced = scenario === 'balanced';
if (
  !['smoke', 'balanced', 'concentrated', 'stream'].includes(scenario!) ||
  !Number.isSafeInteger(seed) ||
  seed < 1 ||
  seed >= 2147483647 ||
  !['on', 'off'].includes(mode!)
)
  throw new Error(
    'Use smoke, concentrated, stream or balanced, seed and on/off',
  );
const count = smoke ? 2 : 100,
  total = smoke ? 9 : 300,
  capacity = smoke ? 1 : 2;
const normal = smoke ? 1 : balanced ? 150 : 100;
const workers = smoke ? [worker] : [worker, worker + '-b'];
const report: Record<string, unknown> = {
  scenario,
  seed,
  enabled,
  operations,
  capacity,
  normal,
  total,
  workers: workers.length,
};
const errors: Record<string, number> = {};
let state = seed;
function random() {
  state = (state * 16807) % 2147483647;
  return state / 2147483647;
}
function stats(samples: number[]) {
  if (!samples.length) return { n: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) =>
    Number(sorted[Math.ceil(sorted.length * p) - 1]?.toFixed(2));
  return {
    n: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: at(1),
  };
}
async function admin(db: Db) {
  const passwords = Object.fromEntries(
    roles.map((role) => [
      'DEMO_' + role + '_PASSWORD',
      randomBytes(24).toString('hex'),
    ]),
  );
  await seedDemoAccounts(db, passwords);
  const result = await request<{ actor: { id: string }; access_token: string }>(
    '/api/auth/login',
    undefined,
    { login: 'demo-admin', password: passwords.DEMO_ADMIN_PASSWORD },
  );
  return { id: result.actor.id, token: result.access_token };
}
type Job = {
  id: string;
  index: number;
  store: Actor;
  pickup: { lat: number; lng: number };
  drop: { lat: number; lng: number };
};
type Pending = Offer & { rider_id: string; expires_at: Date };
async function run(db: Db) {
  const operator = await admin(db);
  const overview = () =>
    request<{
      enabled: boolean;
      total_waiting_orders: number;
      unique_available_slots: number;
      zones: { level: string; waiting_orders: number }[];
    }>('/api/admin/surge', operator, undefined, { get: true });
  const { riders, restaurants, customers } = await request<
    Record<'riders' | 'restaurants' | 'customers', Actor[]>
  >('/api/eval/actors', undefined, {
    riders: count,
    restaurants: 10,
    customers: total,
    near: { lat: 0, lng: 0 },
    rider_capacity: capacity,
  });
  const stores = restaurants.map((store, i) => ({
    store,
    pickup: {
      lat: 0.001 + i * 0.0001,
      lng: i < 5 ? 0.03 + i * 0.0001 : 0.001 + (i - 5) * 0.0001,
    },
  }));
  await batch(stores, async ({ store, pickup }) => {
    await sql`UPDATE restaurant_profiles SET pickup_location=ST_Point(${pickup.lng},${pickup.lat},4326)::geography WHERE actor_id=${store.id}`.execute(
      db,
    );
  });
  const fleet = riders.map((rider, i) => ({
    rider,
    position: {
      lat: 0.001 + random() * 0.0003,
      lng: smoke
        ? i
          ? 0.017
          : 0.01
        : i < (balanced ? 50 : 10)
          ? 0.01 + random() * 0.001
          : 0.024 + random() * 0.001,
    },
  }));
  const ping = (r: Actor, p: { lat: number; lng: number }) =>
    request(riderPath(r) + '/location', r, p);
  const jobs = customers.map((buyer, index) => ({
    buyer,
    index,
    ...stores[(index < normal ? 0 : 5) + (index % 5)]!,
    drop: { lat: 0.002 + random() * 0.001, lng: 0.016 + random() * 0.001 },
    id: '',
  }));
  report.step = 'checkout';
  await batch(jobs, async (j) => {
    j.id = await checkout(j.buyer, j.store, false, j.drop);
    await transition(j.id, j.store, 'ACCEPTED');
  });
  const byId = new Map<string, Job>(jobs.map((j) => [j.id, j]));
  const byRider = new Map(riders.map((r) => [r.id, r]));
  const ready = (items: Job[]) =>
    batch(items, async (j) => {
      await transition(j.id, j.store, 'READY');
    });
  await ready(jobs.slice(0, normal));
  const initial = await overview();
  assert.equal(initial.enabled, enabled);
  report.initial = initial;
  const positions = new Map<string, { lat: number; lng: number }>();
  async function locate(items: typeof fleet) {
    await batch(items, async ({ rider, position }) => {
      await ping(rider, position);
      positions.set(rider.id, position);
    });
  }
  if (!stream) await locate(fleet.slice(0, smoke ? 1 : count));
  const late = smoke ? 0 : 40;
  await ready(jobs.slice(normal, total - late));
  const pressure = await overview();
  report.pressure = pressure;
  assert.equal(pressure.total_waiting_orders, total - late);
  if (!balanced) assert.ok(pressure.zones.some((z) => z.level === 'CRITICAL'));
  const pending = async () =>
    (
      await sql<Pending>`SELECT order_id,rider_id,offer_id,expires_at FROM dispatch_offers WHERE state='PENDING' ORDER BY created_at,offer_id`.execute(
        db,
      )
    ).rows;
  const active = async () =>
    (
      await sql<{
        n: number;
      }>`SELECT count(*)::int AS n FROM dispatch_offers WHERE slot_limit IS NOT NULL`.execute(
        db,
      )
    ).rows[0]!.n;
  const sessions = async () =>
    (
      await sql<{
        n: number;
      }>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE backend_type='client backend' AND state='active'`.execute(
        db,
      )
    ).rows[0]!.n;
  const distances: number[] = [];
  async function accept(o: Pending) {
    const r = byRider.get(o.rider_id)!;
    const j = byId.get(o.order_id)!;
    const pos = positions.get(r.id)!;
    const { rows } = await sql<{
      m: number;
    }>`SELECT ST_Distance(ST_Point(${pos.lng},${pos.lat},4326)::geography,pickup_location) AS m FROM orders WHERE id=${j.id}`.execute(
      db,
    );
    distances.push(rows[0]!.m);
    await request(riderPath(r) + '/offers/' + o.offer_id + '/accept', r);
  }
  async function deliver(o: Pending) {
    const r = byRider.get(o.rider_id)!;
    const j = byId.get(o.order_id)!;
    await ping(r, j.pickup);
    await transition(j.id, r, 'PICKED_UP');
    await ping(r, j.drop);
    positions.set(r.id, j.drop);
    await transition(j.id, r, 'DELIVERED');
  }
  async function serve(offers: Pending[]) {
    await batch(offers, accept);
    await batch(
      Array.from(Map.groupBy(offers, (o) => o.rider_id).values()),
      async (group) => {
        for (const o of group) await deliver(o);
      },
    );
  }
  report.step = 'dispatch';
  await sql`SELECT pg_stat_statements_reset()`.execute(db);
  // Synchronize both modes on the same initial queue. No transaction is held during a refresh in normal operation.
  await db.transaction().execute(async (tx) => {
    await sql`SELECT id FROM orders WHERE status='READY' FOR UPDATE`.execute(
      tx,
    );
    for (const name of workers)
      launchWorker(false, enabled, name, smoke ? 2 : 1);
    for (const name of workers)
      await until(async () =>
        docker('logs', name).includes(
          enabled ? 'Pressure refreshed' : 'Dispatch worker started',
        ),
      );
  });
  const started = performance.now();
  if (stream) {
    // Observe actual failed searches before restoring the fleet.
    await until(
      async () =>
        (
          await sql`SELECT FROM dispatch_requests WHERE misses>0 LIMIT 10`.execute(
            db,
          )
        ).rows.length === 10,
    );
    await locate(fleet);
    report.restored = await overview();
  }
  await until(async () => (await active()) === (smoke ? 1 : 200));
  const initialOffers = await pending();
  report.firstWave = {
    n: initialOffers.length,
    normal: initialOffers.filter((o) => byId.get(o.order_id)!.index < normal)
      .length,
  };
  report.activeSessions = await sessions();
  report.sessionCount = (
    await sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE backend_type='client backend'`.execute(
      db,
    )
  ).rows[0];
  report.resources = docker(
    'stats',
    '--no-stream',
    '--format',
    '{{.CPUPerc}} {{.MemUsage}}',
    ...apis,
    ...workers,
    postgres,
  ).split(/\r?\n/);
  if (smoke) {
    const first = initialOffers[0]!;
    const j = byId.get(first.order_id)!;
    assert.equal(j.index < normal, !enabled);
    assert.equal(first.rider_id, riders[0]!.id);
    assert.equal((await poll(riders[0]!)).offers[0]?.order_id, j.id);
    await serve([first]);
    report.firstAssignment = (
      await sql`SELECT d.order_id,d.rider_id,d.state,extract(epoch FROM d.created_at-q.created_at)::float8 AS wait_s,
      (SELECT extract(epoch FROM d.created_at-created_at)::float8 FROM dispatch_requests WHERE order_id=${jobs[0]!.id}) AS older_wait_s
      FROM dispatch_offers d JOIN dispatch_requests q USING(order_id) WHERE d.offer_id=${first.offer_id}`.execute(
        db,
      )
    ).rows[0];
    report.afterFirst = await overview();
    await until(async () => (await active()) === 1);
    docker('stop', worker);
  } else if (stream) {
    // Eight arrival waves overlap the release of the first 199 reservations.
    await batch(initialOffers.slice(1), accept);
    const groups = Array.from(
      Map.groupBy(initialOffers.slice(1), (o) => o.rider_id).values(),
    );
    for (let i = 0; i < 8; i++) {
      await ready(jobs.slice(total - late + 5 * i, total - late + 5 * (i + 1)));
      await batch(
        groups.slice(
          Math.floor((i * groups.length) / 8),
          Math.floor(((i + 1) * groups.length) / 8),
        ),
        async (group) => {
          for (const o of group) await deliver(o);
        },
      );
    }
  } else {
    await ready(jobs.slice(total - late));
    await until(
      async () =>
        (
          await sql`SELECT FROM dispatch_requests WHERE misses>0 LIMIT 1`.execute(
            db,
          )
        ).rows.length === 1,
    );
    await serve(initialOffers.slice(1));
  }
  const held = smoke ? (await pending())[0]! : initialOffers[0]!;
  report.step = 'recovery';
  if (smoke) {
    await wait(Math.max(0, held.expires_at.getTime() - Date.now() + 100));
    await locate(fleet);
    docker('start', worker);
  }
  let lastPing = performance.now();
  const deadline = performance.now() + 90000;
  while (performance.now() < deadline) {
    if (performance.now() - lastPing > 15000) {
      await batch(riders, async (r) => {
        await ping(r, positions.get(r.id)!);
      });
      lastPing = performance.now();
    }
    const next = (await pending()).filter((o) => o.offer_id !== held.offer_id);
    if (next.length) await serve(next);
    const { rows } = await sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM orders WHERE status<>'DELIVERED'`.execute(
      db,
    );
    if (!rows[0]!.n) break;
    if (!next.length) await wait(100);
  }
  report.clearSeconds = (performance.now() - started) / 1000;
  report.throughput = total / Number(report.clearSeconds);
  report.routes = (
    await sql`SELECT count(*)::int AS n FROM rider_routes`.execute(db)
  ).rows[0];
  assert.deepEqual(report.routes, { n: 0 });
  report.end = await overview();
  report.step = 'reconcile';
  const result = await reconcile(db);
  report.reconciliation = result;
  assert.equal(result.counts.delivered, total);
  assert.equal(result.counts.expired, 1);
  assert.equal(result.counts.incomplete, 0);
  assert.ok(Object.values(result.violations).every((n) => n === 0));
  const { rows } = await sql<{
    id: string;
    first: number;
    accepted: number;
    cleanup: number | null;
  }>`
    SELECT q.order_id AS id,min(extract(epoch FROM d.created_at-q.created_at))::float8 AS first,
    max(extract(epoch FROM d.accepted_at-q.created_at))::float8 AS accepted,
    max(extract(epoch FROM d.resolved_at-d.expires_at)) FILTER(WHERE d.state='EXPIRED')::float8 AS cleanup
    FROM dispatch_requests q JOIN dispatch_offers d USING(order_id) GROUP BY q.order_id`.execute(
    db,
  );
  assert.equal(rows.length, total);
  function waits(items: typeof rows) {
    return {
      offer: stats(items.map((r) => r.first)),
      assignment: stats(items.map((r) => r.accepted)),
      over5: items.filter((r) => r.first > 5).length,
      over15: items.filter((r) => r.first > 15).length,
    };
  }
  report.waits = {
    all: waits(rows),
    normal: waits(rows.filter((r) => byId.get(r.id)!.index < normal)),
    hot: waits(rows.filter((r) => byId.get(r.id)!.index >= normal)),
  };
  report.expiryDelay = rows.find((r) => r.cleanup !== null)?.cleanup;
  report.pickupMeters = stats(distances);
  report.queries = (
    await sql`SELECT sum(calls)::int AS calls, sum(calls) FILTER(WHERE query LIKE '%WITH due AS MATERIALIZED%')::int AS priority, sum(calls) FILTER(WHERE query LIKE '%UNION ALL%' AND query LIKE '%rider_locations%')::int AS refresh FROM pg_stat_statements`.execute(
      db,
    )
  ).rows[0];
  const logs = workers.map((name) =>
    docker('logs', name)
      .split(/\r?\n/)
      .map(
        (line) =>
          JSON.parse(line) as {
            level: number;
            surge?: Record<string, unknown>;
          },
      ),
  );
  assert.ok(logs.flat().every((row) => row.level < 50));
  const decisions = logs
    .flat()
    .flatMap((line) => (line.surge ? [line.surge] : []));
  const samples = (key: string) =>
    decisions.flatMap((d) =>
      typeof d[key] === 'number' ? [d[key] as number] : [],
    );
  report.timing = {
    claim: stats(samples('claimMs')),
    reserve: stats(samples('reserveMs')),
    refresh: stats(samples('refreshMs')),
    changed: decisions.filter(
      (d) => d.changed && Number(d.boost) > 0 && d.outcome === 'offered',
    ).length,
    unavailable: decisions.filter((d) => d.outcome === 'unavailable').length,
    perWorker: logs.map(
      (lines) =>
        lines.filter((line) => line.surge?.outcome === 'offered').length,
    ),
  };
  if (smoke) {
    report.firstDistance = distances[0];
    assert.equal((await overview()).unique_available_slots, 2);
  }
  report.step = 'complete';
}
let db: Db | undefined;
try {
  db = await start(false, false, true, enabled);
  await run(db);
} catch (error) {
  errors.failed = 1;
  console.error(
    'Surge check failed',
    report.step,
    error instanceof Error ? error.name : 'unknown',
  );
  if (error instanceof Error)
    console.error(
      error.stack
        ?.split('\n')
        .filter((line) => line.includes('surge-bench.ts')),
    );
} finally {
  await db?.destroy();
  finish(report, errors, false, workers);
}
