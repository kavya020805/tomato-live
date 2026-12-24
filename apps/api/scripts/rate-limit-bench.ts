import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { sql } from 'kysely';
import { policies, timing } from '../src/rate-limit/policy.ts';
import { cleanupQuery, consumeQuery } from '../src/rate-limit/store.ts';
import { openTracking } from '../test/support/sse.ts';
import {
  apis,
  batch,
  docker,
  finish,
  port,
  postgres,
  start,
  until,
  urls,
  type Actor,
  type Db,
} from './bench-stack.ts';
import {
  checkout,
  near,
  operations,
  poll,
  provision,
  request,
  riderPath,
  transition,
} from './reliability-http.ts';
import { reconcile } from './reconcile.ts';

const [scenario = '', mode = '', rawSeed = '17'] = process.argv.slice(2);
const seed = Number(rawSeed);
const enabled = mode === 'on';
const comparable = ['evaluator', 'mixed'].includes(scenario);
if (
  !(comparable || ['smoke', 'race', 'storage'].includes(scenario)) ||
  !(enabled || (comparable && mode === 'off')) ||
  !Number.isSafeInteger(seed) ||
  seed < 1 ||
  seed >= 2147483647
)
  throw new Error(
    'Use evaluator or mixed with on/off, or smoke, race or storage with on, then an optional seed',
  );
process.env.BENCH_IMAGE ??= 'tomato-live-api:phase10';
process.env.RATE_LIMIT_ENABLED = String(enabled);
process.env.RATE_LIMIT_CLEANUP_SECONDS = '5';

const report: Record<string, unknown> = { scenario, enabled, seed, operations };
const errors: Record<string, number> = {};
let state = seed;
const random = () => (state = (state * 16807) % 2147483647) / 2147483647;

function stats(samples: number[]) {
  if (!samples.length) return { n: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (p: number) =>
    Number(sorted[Math.ceil(sorted.length * p) - 1]!.toFixed(2));
  return {
    n: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: at(1),
  };
}
const timings = new Map<string, number[]>();
async function timed<T>(name: string, run: () => Promise<T>) {
  const started = performance.now();
  const result = await run();
  const samples = timings.get(name) ?? [];
  samples.push(performance.now() - started);
  timings.set(name, samples);
  return result;
}
const summarize = () =>
  Object.fromEntries(
    Array.from(timings, ([name, samples]) => [name, stats(samples)]),
  );

// Unlike request(), report the outcome so rejected calls can be counted.
let turn = 0;
async function call(path: string, actor: Actor, body?: unknown, api?: number) {
  const started = performance.now();
  const response = await fetch(urls[api ?? turn++ % 2] + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      authorization: 'Bearer ' + actor.token,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(10_000),
  });
  const payload = (await response.json()) as { error?: { code: string } };
  return {
    status: response.status,
    code: payload.error?.code,
    retry: Number(response.headers.get('retry-after')),
    remaining: response.headers.get('ratelimit'),
    requestId: response.headers.get('x-request-id'),
    payload,
    ms: performance.now() - started,
  };
}
const ask = (actor: Actor, order_id: string = randomUUID(), api?: number) =>
  call(
    '/api/support/ask',
    actor,
    { order_id, question: 'Where is my order?' },
    api,
  );
const ping = (rider: Actor, point: { lat: number; lng: number }) =>
  request(riderPath(rider) + '/location', rider, point);
const count = <T>(items: T[], test: (item: T) => boolean) =>
  items.filter(test).length;

async function one<T>(query: { execute(db: Db): Promise<{ rows: T[] }> }) {
  return (await query.execute(db!)).rows[0]!;
}
const table = () =>
  one(sql`SELECT count(*)::int AS rows,pg_total_relation_size('rate_limits')::int AS bytes,
    pg_relation_size('rate_limits')::int AS heap_bytes,
    (SELECT n_tup_upd::int FROM pg_stat_user_tables WHERE relname='rate_limits') AS updates,
    (SELECT n_tup_hot_upd::int FROM pg_stat_user_tables WHERE relname='rate_limits') AS hot_updates
    FROM rate_limits`);
const resources = () =>
  docker(
    'stats',
    '--no-stream',
    '--format',
    '{{.CPUPerc}} {{.MemUsage}}',
    ...apis,
    postgres,
  ).split(/\r?\n/);

// Sample sessions and lock waits without holding a connection between samples.
function sampler() {
  const stop = new AbortController();
  const peak = { sessions: 0, active: 0, lockWaits: 0, samples: 0 };
  const done = (async () => {
    while (!stop.signal.aborted) {
      const row = await one(
        sql<{
          sessions: number;
          active: number;
          waits: number;
        }>`SELECT count(*)::int AS sessions,count(*) FILTER(WHERE state='active')::int AS active,
          count(*) FILTER(WHERE wait_event_type='Lock')::int AS waits FROM pg_stat_activity WHERE backend_type='client backend'`,
      );
      peak.samples++;
      peak.sessions = Math.max(peak.sessions, row.sessions);
      peak.active = Math.max(peak.active, row.active);
      peak.lockWaits = Math.max(peak.lockWaits, row.waits);
      await wait(250, undefined, { signal: stop.signal }).catch(() => {});
    }
  })();
  return async () => {
    stop.abort();
    await done;
    return peak;
  };
}
const statements = () =>
  one(sql`SELECT sum(calls)::int AS calls,round(sum(total_exec_time)::numeric,1)::float8 AS total_ms,
    coalesce(sum(calls) FILTER(WHERE query LIKE '%INSERT INTO rate_limits AS r%'),0)::int AS admission_calls,
round((sum(total_exec_time) FILTER(WHERE query LIKE '%INSERT INTO rate_limits AS r%')/greatest(1,sum(calls) FILTER(WHERE query LIKE '%INSERT INTO rate_limits AS r%')))::numeric,4)::float8 AS admission_mean_ms,
    round((max(max_exec_time) FILTER(WHERE query LIKE '%INSERT INTO rate_limits AS r%'))::numeric,3)::float8 AS admission_max_ms,
    round((sum(total_exec_time) FILTER(WHERE query LIKE '%rate_limits%'))::numeric,1)::float8 AS limiter_ms
    FROM pg_stat_statements`);

// Admission latency observed by the API, including its pool wait.
function summaries() {
  const lines = apis.flatMap((name) =>
    docker('logs', name)
      .split(/\r?\n/)
      .map(
        (line) =>
          JSON.parse(line) as {
            level: number;
            msg: string;
            rateLimit?: {
              policies?: Record<string, Record<string, number>>;
              removed?: number;
              cleanupMs?: number;
            };
          },
      ),
  );
  const totals = {
    allowed: 0,
    rejected: 0,
    unavailable: 0,
    storeMs: 0,
    max: 0,
  };
  for (const line of lines)
    for (const p of Object.values(line.rateLimit?.policies ?? {})) {
      totals.allowed += p.allowed!;
      totals.rejected += p.rejected!;
      totals.unavailable += p.unavailable!;
      totals.storeMs += p.meanStoreMs! * (p.allowed! + p.rejected!);
      totals.max = Math.max(totals.max, p.maxStoreMs!);
    }
  const decided = totals.allowed + totals.rejected;
  return {
    allowed: totals.allowed,
    rejected: totals.rejected,
    unavailable: totals.unavailable,
    meanMs: Number((totals.storeMs / Math.max(1, decided)).toFixed(2)),
    maxMs: totals.max,
    errors: count(lines, (line) => line.level >= 50),
    cleanups: lines.flatMap(({ rateLimit }) =>
      rateLimit?.removed
        ? [{ removed: rateLimit.removed, ms: rateLimit.cleanupMs! }]
        : [],
    ),
  };
}

async function reconciled(delivered: number) {
  const result = await reconcile(db!);
  report.reconciliation = result;
  assert.equal(result.counts.delivered, delivered);
  assert.equal(result.counts.incomplete, 0);
  assert.ok(Object.values(result.violations).every((n) => n === 0));
}

async function evaluator() {
  const { riders, restaurants, customers } = await provision(100, 10, 300);
  await sql`SELECT pg_stat_statements_reset()`.execute(db!);
  const jobs = customers.map((buyer, i) => ({
    buyer,
    store: restaurants[i % 10]!,
    drop: { lat: near.lat + random() * 0.01, lng: near.lng + random() * 0.01 },
  }));
  const homes = riders.map(() => ({
    lat: near.lat - 0.005 + random() * 0.01,
    lng: near.lng - 0.005 + random() * 0.01,
  }));
  const sent = new Map<number, number>();
  const gps: number[] = [];
  let unique = 0;
  const done = new AbortController();
  const { signal } = done;
  const began = performance.now();
  async function move(i: number) {
    // A distinct latitude identifies this ping in the resulting SSE frame.
    const lat = Number((homes[i]!.lat + ++unique / 1e7).toFixed(9));
    sent.set(lat, performance.now());
    await timed('location', () =>
      ping(riders[i]!, { lat, lng: homes[i]!.lng }),
    );
  }
  // Every rider pings each five seconds, evenly spread like independent phones.
  const waves = riders.map(async (_, i) => {
    for (let next = began + i * 50; !signal.aborted; next += 5000) {
      await wait(Math.max(0, next - performance.now()), undefined, {
        signal,
      }).catch(() => {});
      if (!signal.aborted) await move(i);
    }
  });
  let delivered = 0;
  const streams: Promise<void>[] = [];
  const work = riders.map(async (rider) => {
    const seen = new Set<string>();
    while (!signal.aborted) {
      const { offers } = await timed('offers', () => poll(rider));
      for (const offer of offers) {
        if (seen.has(offer.offer_id)) continue;
        seen.add(offer.offer_id);
        await timed('accept', () =>
          request(
            `${riderPath(rider)}/offers/${offer.offer_id}/accept`,
            rider,
            {},
          ),
        );
        for (const status of ['PICKED_UP', 'DELIVERED']) {
          await wait(3000);
          await timed('status', () =>
            transition(offer.order_id, rider, status),
          );
        }
        delivered++;
      }
      await wait(1000, undefined, { signal }).catch(() => {});
    }
  });
  // The first 100 customers follow their orders, split across both APIs.
  async function follow(id: string, buyer: Actor, api: number) {
    const stream = await timed('tracking', () =>
      openTracking(urls[api]!, id, buyer.token),
    );
    let assignedAt = Infinity;
    for (;;) {
      const frame = await stream.next(30_000);
      if (!frame) throw new Error('Stream ended early');
      if (frame.event === 'assignment') assignedAt = performance.now();
      if (frame.event === 'location') {
        const at = (frame.data.location as { lat: number } | null)?.lat;
        const from = at === undefined ? undefined : sent.get(at);
        // Assignment first replays an older position, which is not latency.
        if (from !== undefined && from > assignedAt)
          gps.push(performance.now() - from);
      }
      if (frame.event === 'completed') return stream.close();
    }
  }
  const sampling = sampler();
  // The same arrival schedule in both modes: 300 orders over 40 seconds.
  const arrivals = jobs.map(async ({ buyer, store, drop }, i) => {
    await wait((i * 40_000) / jobs.length);
    const id = await timed('checkout and payment', () =>
      checkout(buyer, store, false, drop),
    );
    if (i < 100) streams.push(follow(id, buyer, i % 2));
    for (const status of ['ACCEPTED', 'READY'])
      await timed('status', () => transition(id, store, status));
    await timed('order read', () =>
      request('/api/orders/' + id, buyer, undefined, { get: true }),
    );
  });
  const midway = wait(20_000).then(() => (report.resources = resources()));
  const failure = Promise.all([...waves, ...work, ...arrivals, midway]);
  failure.catch(() => done.abort());
  await Promise.all(arrivals);
  await Promise.race([
    failure,
    until(() => Promise.resolve(delivered === jobs.length)),
  ]);
  report.clearSeconds = (performance.now() - began) / 1000;
  await Promise.all(streams);
  done.abort();
  await failure;
  report.sessions = await sampling();
  const elapsed = (performance.now() - began) / 1000;
  report.requestsPerSecond = operations.success / elapsed;
  report.gpsToSseMs = stats(gps);
  report.streams = streams.length;
  const waits = (
    await sql<{ offer: number; accepted: number }>`
      SELECT extract(epoch FROM min(d.created_at)-q.created_at)::float8*1000 AS offer,
        extract(epoch FROM max(d.accepted_at)-q.created_at)::float8*1000 AS accepted
      FROM dispatch_requests q JOIN dispatch_offers d USING(order_id) GROUP BY q.order_id,q.created_at`.execute(
      db!,
    )
  ).rows;
  report.readyToOfferMs = stats(waits.map((row) => row.offer));
  report.readyToAcceptMs = stats(waits.map((row) => row.accepted));
  assert.equal(operations.unexpectedHttp + operations.transportFailures, 0);
  await reconciled(300);
}

// A single customer floods while others keep an ordinary pace.
async function mixed() {
  const seconds = 20;
  const {
    riders,
    restaurants: [store],
    customers,
  } = await provision(100, 1, 61);
  const [abuser, ...legitimate] = customers;
  const orders = new Map<string, string>();
  await batch(customers, async (buyer) => {
    orders.set(buyer.id, await checkout(buyer, store!));
  });
  await sql`SELECT pg_stat_statements_reset()`.execute(db!);
  const until20 = AbortSignal.timeout(seconds * 1000);
  const outcomes = new Map<string, number>();
  const flood = Array.from({ length: 20 }, async (_, i) => {
    while (!until20.aborted) {
      const support = i % 4 === 0;
      const id = orders.get(abuser!.id)!;
      const result = support
        ? await ask(abuser!, id)
        : await call('/api/orders/' + id, abuser!);
      const key = `${support ? 'support' : 'order read'} ${result.status}`;
      outcomes.set(key, (outcomes.get(key) ?? 0) + 1);
    }
  });
  let rejected = 0;
  const watch = async (name: string, buyer: Actor) => {
    const id = orders.get(buyer.id)!;
    const result =
      name === 'support'
        ? await ask(buyer, id)
        : await call('/api/orders/' + id, buyer);
    if (result.status !== 200) rejected++;
    const samples = timings.get(name) ?? [];
    samples.push(result.ms);
    timings.set(name, samples);
  };
  const readers = legitimate.map(async (buyer, i) => {
    await wait(i * 16);
    if (i % 3 === 0) await watch('support', buyer);
    while (!until20.aborted) {
      await watch('order read', buyer);
      await wait(1000);
    }
  });
  const streams = await Promise.all(
    legitimate
      .slice(0, 20)
      .map((buyer, i) =>
        openTracking(urls[i % 2]!, orders.get(buyer.id)!, buyer.token),
      ),
  );
  let heartbeats = 0;
  const tracking = streams.map(async (stream) => {
    while (!until20.aborted)
      if ((await stream.next(20_000))?.event) heartbeats++;
      else throw new Error('Stream closed under load');
  });
  const movement = (async () => {
    for (let wave = 0; wave < seconds / 5; wave++) {
      await Promise.all(
        riders.map((rider) => timed('location', () => ping(rider, near))),
      );
      await wait(5000);
    }
  })();
  const sampling = sampler();
  await wait(8000);
  report.resources = resources();
  await Promise.all([...flood, ...readers, movement]);
  report.sessions = await sampling();
  for (const stream of streams) stream.close();
  await Promise.allSettled(tracking);
  report.abusive = Object.fromEntries(outcomes);
  report.legitimateRejected = rejected;
  report.streamFrames = heartbeats;
  assert.equal(rejected, 0);
  assert.equal(operations.unexpectedHttp, 0);
  if (enabled) {
    for (const [name, policy] of [
      ['order read', policies.order_read],
      ['support', policies.support],
    ] as const) {
      const admitted = outcomes.get(name + ' 200') ?? 0;
      assert.ok(admitted >= policy.burst);
      // One second covers requests in flight when the window closes.
      assert.ok(
        admitted <=
          policy.burst + Math.ceil(((seconds + 1) * policy.perMinute) / 60),
      );
    }
  }
}

// Exact accounting: burst plus whole intervals between first and last admission.
async function race() {
  const { customers } = await provision(0, 0, 5);
  const { burst } = policies.support;
  const { intervalUs } = timing(policies.support);
  const rounds = [];
  for (const actor of customers) {
    const started = performance.now();
    const results = await Promise.all(
      Array.from({ length: 100 }, () => ask(actor)),
    );
    const elapsedMs = performance.now() - started;
    const allowed = count(results, (r) => r.status === 404);
    const limited = results.filter((r) => r.status === 429);
    assert.equal(allowed + limited.length, 100);
    assert.ok(allowed >= burst);
    assert.ok(allowed <= burst + Math.floor((elapsedMs * 1000) / intervalUs));
    assert.ok(limited.every((r) => r.code === 'RATE_LIMIT_EXCEEDED'));
    assert.ok(limited.every((r) => r.retry >= 1 && r.retry <= 6));
    rounds.push({
      allowed,
      rejected: limited.length,
      elapsedMs: Math.round(elapsedMs),
      latency: stats(results.map((r) => r.ms)),
    });
  }
  report.burst = burst;
  report.rounds = rounds;
}

async function storage() {
  const { customers } = await provision(0, 0, 50);
  // Index fixtures: expired subjects from earlier hours and active subjects.
  // Each batch stays inside the application's own statement timeout.
  const fill = async (policy: string, rows: number, age: number) => {
    for (let from = 1; from <= rows; from += 5000)
      await sql`INSERT INTO rate_limits (policy,subject,tat)
        SELECT ${policy},decode(md5(${policy}||i),'hex'),statement_timestamp()-(${age}+i%36000)*interval '1 second'
        FROM generate_series(${from}::int,${Math.min(rows, from + 4999)}::int) i`.execute(
        db!,
      );
  };
  await fill('active', 10_000, -90_000);
  await fill('expired', 100_000, 7200);
  await sql`ANALYZE rate_limits`.execute(db!);
  report.filled = await table();
  const explain = async (name: string, query: ReturnType<typeof sql>) => {
    // Roll back so the measured statement leaves the fixture unchanged.
    await db!
      .transaction()
      .execute(async (tx) => {
        const { rows } = await sql<{
          'QUERY PLAN': string;
        }>`EXPLAIN (ANALYZE, BUFFERS) ${query}`.execute(tx);
        report[name] = rows
          .map((row) => row['QUERY PLAN'])
          .filter((line) => /Scan|Conflict|Limit|Lock|Delete|Time/.test(line));
        throw new Error('rollback');
      })
      .catch((error: Error) => {
        if (error.message !== 'rollback') throw error;
      });
  };
  const key = Buffer.from(
    (await one(sql<{ s: string }>`SELECT md5('active1') AS s`)).s,
    'hex',
  );
  const generous = { perMinute: 60, burst: 10_000 };
  await sql`UPDATE rate_limits SET tat=statement_timestamp() WHERE policy='active' AND subject=${key}`.execute(
    db!,
  );
  await explain('admissionPlan', consumeQuery('active', key, generous));
  await explain('cleanupPlan', cleanupQuery);
  assert.ok(
    (report.cleanupPlan as string[]).every(
      (line) => !line.includes('Seq Scan'),
    ),
  );
  const started = performance.now();
  let remaining = 1;
  const readers = customers.map(async (actor) => {
    while (remaining) {
      await timed('identity read during cleanup', () =>
        request('/api/auth/me', actor, undefined, { get: true }),
      );
      await wait(500);
    }
  });
  while (remaining) {
    remaining = (
      await one(
        sql<{
          n: number;
        }>`SELECT count(*)::int AS n FROM rate_limits WHERE policy='expired'`,
      )
    ).n;
    if (performance.now() - started > 90_000) throw new Error('Slow cleanup');
    await wait(250);
  }
  report.drainSeconds = (performance.now() - started) / 1000;
  await Promise.all(readers);
  const active = await one(
    sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM rate_limits WHERE policy='active'`,
  );
  assert.equal(active.n, 10_000);
  await sql`VACUUM rate_limits`.execute(db!);
  report.drained = await table();
}

async function restart(name: string) {
  const index = apis.indexOf(name);
  docker('restart', '--time', '10', name);
  if (index === -1) return;
  urls[index] = 'http://' + port(name, '3000');
  await until(async () => (await fetch(urls[index]! + '/ready')).ok);
}

async function smoke() {
  const {
    riders: [rider],
    restaurants: [store],
    customers: [buyer, neighbour],
  } = await provision(1, 1, 2);
  const steps: Record<string, unknown> = {};
  report.steps = steps;
  await ping(rider!, near);
  const id = await checkout(buyer!, store!, true, near);
  const stream = await openTracking(urls[0]!, id, buyer!.token);
  assert.equal((await stream.next())?.event, 'snapshot');
  const answer = await ask(buyer!, id);
  assert.equal(answer.status, 200);
  steps.support = (answer.payload as { mode?: string }).mode;

  // One allowance spent alternately through both containers.
  const first = performance.now();
  const results = [];
  for (let i = 0; i < 12; i++) results.push(await ask(buyer!, id, i % 2));
  const admitted = count(results, (r) => r.status === 200);
  const refused = results.at(-1)!;
  assert.equal(refused.status, 429);
  assert.equal(admitted, 9);
  assert.ok(refused.retry >= 1 && refused.retry <= 6);
  steps.shared = {
    admitted: admitted + 1,
    rejected: 12 - admitted,
    retryAfter: refused.retry,
    rateLimit: refused.remaining,
    body: refused.payload,
  };
  assert.equal((await ask(neighbour!)).status, 404);
  steps.neighbour = 'admitted';

  // Real time passes here. Nothing touches the stored state.
  await wait(refused.retry * 1000);
  assert.equal((await ask(buyer!, id)).status, 200);
  steps.recovered = 'admitted after the advised wait';

  await restart(apis[1]!);
  const persisted = [];
  for (let i = 0; i < 10; i++) persisted.push(await ask(buyer!, id, 1));
  const elapsed = (performance.now() - first) / 1000;
  const total = 1 + admitted + 1 + count(persisted, (r) => r.status === 200);
  assert.ok(total <= 10 + Math.ceil(elapsed / 6));
  assert.ok(count(persisted, (r) => r.status === 429) >= 5);
  steps.afterRestart = { totalAdmitted: total, elapsedSeconds: elapsed };

  for (const status of ['ACCEPTED', 'READY'])
    await transition(id, store!, status);
  let offer: Awaited<ReturnType<typeof poll>>['offers'][number] | undefined;
  await until(async () => !!(offer = (await poll(rider!)).offers[0]));
  assert.equal(offer!.order_id, id);
  await request(
    `${riderPath(rider!)}/offers/${offer!.offer_id}/accept`,
    rider,
    {},
  );
  await ping(rider!, { lat: near.lat + 0.001, lng: near.lng });
  for (const status of ['PICKED_UP', 'DELIVERED'])
    await transition(id, rider!, status);
  const events = [];
  for (let frame = await stream.next(); frame; frame = await stream.next())
    events.push(frame.event);
  assert.equal(events.at(-1), 'completed');
  steps.trackingEvents = events;
  const { n } = await one(
    sql<{
      n: number;
    }>`SELECT count(*)::int AS n FROM dispatch_offers WHERE slot_limit IS NOT NULL`,
  );
  assert.equal(n, 0);
  steps.occupiedSlots = n;
  report.table = await table();
  await reconciled(1);
}

let db: Db | undefined;
try {
  db = await start(true, false, true);
  await { evaluator, mixed, race, storage, smoke }[scenario]!();
  if (scenario !== 'smoke') {
    report.latencyMs = summarize();
    report.statements = await statements();
    report.table = await table();
  }
  // Let both APIs emit a final summary before reading their logs.
  await wait(5500);
  report.limiter = summaries();
  assert.equal((report.limiter as { errors: number }).errors, 0);
  if (!enabled)
    assert.equal((report.table as { rows: number } | undefined)?.rows, 0);
} catch (error) {
  errors.failed = 1;
  report.failure = error instanceof Error ? error.name : 'unknown';
  if (error instanceof Error)
    report.site = error.stack
      ?.split('\n')
      .filter((line) => line.includes('rate-limit-bench.ts'))
      .slice(0, 4);
} finally {
  await db?.destroy();
  finish(report, errors);
}
