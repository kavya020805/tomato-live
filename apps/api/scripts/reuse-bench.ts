import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { sql } from 'kysely';
import { openDatabase } from '../src/db/database.ts';
import { createLogger } from '../src/logger.ts';
import { postgisImage } from '../test/integration/postgis-image.ts';
import { testEnv } from '../test/support/config.ts';
import { sign } from '../test/support/payment.ts';

const name = 'phase5b-' + randomUUID();
const directory = '.tools/' + name;
mkdirSync('.tools', { recursive: true });
mkdirSync(directory);
const password = randomBytes(24).toString('hex');
const postgres = name + '-db';
const image = 'tomato-live-api:smoke';
const apis = [name + '-a', name + '-b'];
const urls: string[] = [];
const database = (host: string) =>
  'postgresql://postgres:' + password + '@' + host + '/postgres';
const docker = (...args: string[]) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      ...testEnv,
      POSTGRES_PASSWORD: password,
      DATABASE_URL: database(postgres),
    },
  }).trim();

async function until(test: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    try {
      if (await test()) return;
    } catch {
      /* Startup probes may fail before binding. */
    }
    await wait(200);
  }
  throw new Error('Startup failed');
}

async function start() {
  docker('network', 'create', name);
  const run = ['run', '-d', '--network', name, '--name'];
  docker(
    ...run,
    postgres,
    '-e',
    'POSTGRES_PASSWORD',
    '-p',
    '127.0.0.1::5432',
    postgisImage,
  );
  await until(async () =>
    docker(
      'exec',
      postgres,
      'pg_isready',
      '-h',
      '127.0.0.1',
      '-U',
      'postgres',
    ).includes('accepting connections'),
  );
  docker(
    'run',
    '--rm',
    '--network',
    name,
    '-e',
    'DATABASE_URL',
    image,
    'node',
    'apps/api/dist/db/migrate.js',
  );
  for (const api of apis) {
    docker(
      ...run,
      api,
      '-p',
      '127.0.0.1::3000',
      '-e',
      'DATABASE_URL',
      '-e',
      'JWT_SECRET',
      '-e',
      'PAYMENT_WEBHOOK_SECRET',
      '-e',
      'ENABLE_EVAL_ENDPOINTS=true',
      '-e',
      'DISPATCH_WORKER_ENABLED=true',
      '-e',
      'LOG_LEVEL=debug',
      image,
    );
    const url = 'http://' + docker('port', api, '3000/tcp');
    await until(async () => (await fetch(url + '/ready')).ok);
    urls.push(url);
  }
  return openDatabase(
    database(docker('port', postgres, '5432/tcp')),
    createLogger('silent'),
  );
}

type Db = Awaited<ReturnType<typeof start>>;
type Actor = { id: string; token: string };
type Assignment = { order_id: string; rider: Actor };
let round = 0;
const errors: Record<string, number> = {};
function error(label: string) {
  errors[label] = (errors[label] ?? 0) + 1;
}
async function request(
  path: string,
  actor?: Actor,
  payload?: unknown,
  headers: Record<string, string> = {},
  method = 'POST',
) {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const res = await fetch(urls[round++ % 2] + path, {
    method,
    headers: {
      ...(actor ? { authorization: 'Bearer ' + actor.token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body ? { body } : {}),
  });
  if (!res.ok) {
    error(
      method +
        ' ' +
        path
          .split('/')
          .at(-1)
          ?.replace(/[0-9a-f-]{36}/g, 'id') +
        ' ' +
        res.status,
    );
    throw new Error('HTTP failure');
  }
  return res.json();
}
async function batch<T>(
  items: T[],
  perform: (item: T, index: number) => Promise<void>,
) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(items.length, 12) }, async () => {
      while (next < items.length) {
        const i = next++;
        await perform(items[i]!, i);
      }
    }),
  );
}
const latency = { accept: [] as number[], release: [] as number[] };
function percentiles(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return [0.5, 0.95, 0.99].map(
    (p) => sorted[Math.ceil(p * sorted.length) - 1] ?? null,
  );
}
let peak = 0,
  blocked = 0,
  pings = 0;
async function workload(db: Db) {
  const near = { lat: 23.02, lng: 72.57 };
  const { riders, restaurants, customers } = (await request(
    '/api/eval/actors',
    undefined,
    { riders: 100, customers: 300, restaurants: 10, rider_capacity: 2, near },
  )) as Record<'riders' | 'restaurants' | 'customers', Actor[]>;
  const orders: { order_id: string; store: Actor }[] = [];
  const transition = (id: string, actor: Actor, status: string) =>
    request('/api/orders/' + id + '/status', actor, { status });
  await batch(customers, async (buyer, i) => {
    const store = restaurants[i % 10]!;
    const { id } = await request(
      '/api/orders',
      buyer,
      { restaurant_id: store.id, total: 100 },
      { 'idempotency-key': randomUUID() },
    );
    const event = {
      id: randomUUID(),
      type: 'payment.succeeded',
      data: { order_id: id, amount: 100 },
    };
    await request('/api/payments/webhook', undefined, event, {
      'x-signature': sign(Buffer.from(JSON.stringify(event))),
    });
    await transition(id, store, 'ACCEPTED');
    orders.push({ order_id: id, store });
  });

  const riderPath = (r: Actor) => '/api/riders/' + r.id;
  let step = 0;
  async function ping() {
    const phase = step++ * 0.04;
    await batch(riders, async (r, i) => {
      const angle = (2 * Math.PI * i) / 100 + phase;
      await request(riderPath(r) + '/location', r, {
        lat: near.lat + 0.007 * Math.sin(angle),
        lng: near.lng + 0.007 * Math.cos(angle),
      });
      pings++;
    });
  }
  await ping();
  let moving = Promise.resolve();
  const timer = setInterval(() => {
    moving = moving.then(ping).catch(() => error('movement'));
  }, 5000);
  try {
    const startTime = performance.now();
    await batch(orders, async (o) => {
      await transition(o.order_id, o.store, 'READY');
    });
    const waiting: Assignment[] = [];
    let delivered = 0,
      nextDelivery = Infinity;
    while (delivered < 300 && performance.now() - startTime < 90000) {
      await batch(riders, async (rider) => {
        const path = riderPath(rider) + '/offers';
        const { offers } = (await request(
          path,
          rider,
          undefined,
          {},
          'GET',
        )) as { offers: { order_id: string; offer_id: string }[] };
        for (const offer of offers) {
          const before = performance.now();
          const result = await request(
            path + '/' + offer.offer_id + '/accept',
            rider,
          );
          latency.accept.push(performance.now() - before);
          if (
            result.order_id !== offer.order_id ||
            result.rider_id !== rider.id ||
            result.status !== 'ACCEPTED'
          )
            throw new Error('Assignment mismatch');
          await transition(offer.order_id, rider, 'PICKED_UP');
          waiting.push({ order_id: offer.order_id, rider });
        }
      });
      const sample = (
        await sql<{ occupied: number; missed: number }>`SELECT
 (SELECT count(*)::int FROM dispatch_offers WHERE slot_limit IS NOT NULL) AS occupied,
 (SELECT count(*)::int FROM dispatch_requests WHERE assigned_at IS NULL AND misses>0) AS missed`.execute(
          db,
        )
      ).rows[0]!;
      peak = Math.max(peak, sample.occupied);
      if (
        nextDelivery === Infinity &&
        waiting.length === 200 &&
        sample.missed === 100
      ) {
        blocked = sample.missed;
        nextDelivery = performance.now() + 2000;
      }
      if (performance.now() >= nextDelivery) {
        nextDelivery = performance.now() + 1000;
        await batch(waiting.splice(0, 20), async (item) => {
          const before = performance.now();
          await transition(item.order_id, item.rider, 'DELIVERED');
          latency.release.push(performance.now() - before);
          delivered++;
        });
      }
      await wait(150);
    }
  } finally {
    clearInterval(timer);
    await moving;
  }
}

async function audit(db: Db) {
  const orders = (
    await sql<{
      delivered: boolean;
      events: number;
      paid: boolean;
      assigned: boolean;
    }>`
 SELECT o.status='DELIVERED' AS delivered,
 (SELECT count(*)::int FROM order_events e WHERE e.order_id=o.id AND e.status='DELIVERED') AS events,
 o.payment_status='SUCCEEDED' AND EXISTS(SELECT FROM payment_events p WHERE p.order_id=o.id) AS paid,
 q.assigned_at IS NOT NULL AND q.invalidated_at IS NULL AS assigned
 FROM orders o LEFT JOIN dispatch_requests q ON q.order_id=o.id`.execute(db)
  ).rows;
  const offers = (
    await sql<{
      state: string;
      accepted: boolean;
      occupied: boolean;
      duplicate: boolean;
      violation: boolean;
      first_ms: number | null;
      reuse_ms: number | null;
    }>`
 WITH history AS (
 SELECT d.*,p.capacity,q.created_at AS ready,
 count(d.accepted_at) OVER(PARTITION BY d.order_id) AS assignments,
 lag(d.resolved_at) OVER(PARTITION BY d.rider_id,d.slot ORDER BY d.created_at) AS prior_end
 FROM dispatch_offers d JOIN rider_profiles p ON p.actor_id=d.rider_id JOIN dispatch_requests q USING(order_id))
 SELECT state,accepted_at IS NOT NULL AS accepted, slot_limit IS NOT NULL AS occupied,
 assignments>1 AS duplicate,slot>capacity OR coalesce(created_at<prior_end,false) AS violation,
 CASE WHEN attempt=1 THEN (extract(epoch FROM created_at-ready)*1000)::float8 END AS first_ms,
 (extract(epoch FROM created_at-prior_end)*1000)::float8 AS reuse_ms
 FROM history`.execute(db)
  ).rows;
  const first = offers.flatMap((row) => row.first_ms ?? []);
  const reused = offers.flatMap((row) => row.reuse_ms ?? []);
  return {
    created: orders.length,
    offers: offers.length,
    accepted: offers.filter((row) => row.accepted).length,
    delivered: orders.filter((row) => row.delivered).length,
    completed: offers.filter((row) => row.state === 'COMPLETED').length,
    reused: reused.length,
    peak,
    initiallyFeasible: orders.length - blocked,
    blocked,
    firstOfferMs: percentiles(first),
    initialOfferMs: percentiles(
      offers
        .filter((row) => row.reuse_ms === null)
        .flatMap((row) => row.first_ms ?? []),
    ),
    blockedOfferMs: percentiles(
      offers
        .filter((row) => row.reuse_ms !== null)
        .flatMap((row) => row.first_ms ?? []),
    ),
    acceptMs: percentiles(latency.accept),
    deliveryReleaseMs: percentiles(latency.release),
    reuseGapMs: percentiles(reused),
    backlog: orders.filter((row) => !row.assigned).length,
    incomplete: orders.filter((row) => !row.delivered).length,
    unoffered: orders.length - first.length,
    expired: offers.filter((row) => row.state === 'EXPIRED').length,
    occupied: offers.filter((row) => row.occupied).length,
    orphans: offers.filter((row) => row.state === 'PENDING').length,
    duplicateAssignments: offers.filter((row) => row.duplicate).length,
    capacityViolations: offers.filter((row) => row.violation).length,
    duplicateDeliveries: orders.filter((row) => row.events > 1).length,
    missingEvidence: orders.filter((row) => !row.paid || !row.events).length,
  };
}
const report: Record<string, unknown> = { errors };
try {
  const db = await start();
  try {
    const begin = performance.now();
    try {
      await workload(db);
    } catch {
      error('workload interrupted');
    }
    report.runtimeMs = performance.now() - begin;
    report.pings = pings;
    const stats = await audit(db);
    Object.assign(report, stats);
    const byWorker = apis.map((api) => {
      const logs = docker('logs', api);
      if (/"level":(50|60)/.test(logs)) error('server log');
      return logs.match(/"outcome":"offered"/g)?.length ?? 0;
    });
    report.byWorker = byWorker;
    if (
      byWorker.some((n) => n === 0) ||
      byWorker.reduce((total, count) => total + count, 0) !== 300 ||
      stats.created !== 300 ||
      stats.offers !== 300 ||
      stats.delivered !== 300 ||
      stats.accepted !== 300 ||
      stats.completed !== 300 ||
      stats.peak !== 200 ||
      stats.blocked !== 100 ||
      stats.reused !== 100 ||
      stats.occupied ||
      stats.duplicateAssignments ||
      stats.capacityViolations ||
      stats.duplicateDeliveries ||
      stats.missingEvidence ||
      stats.backlog ||
      stats.unoffered ||
      stats.orphans ||
      stats.expired
    )
      error('invariants');
  } finally {
    await db.destroy();
  }
} catch {
  error('infrastructure');
} finally {
  for (const args of [
    ...apis.map((api) => ['rm', '-fv', api]),
    ['rm', '-fv', postgres],
    ['network', 'rm', name],
  ]) {
    try {
      docker(...args);
    } catch {
      error('cleanup');
    }
  }
  const file = directory + '/summary.json';
  writeFileSync(file, JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(file, report);
  if (Object.keys(errors).length) process.exitCode = 1;
}
