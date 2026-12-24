import { strict as assert } from 'node:assert';
import { sql } from 'kysely';
import { meters, type Point } from '../src/batching/planner.ts';
import { etaConfig } from '../src/eta/config.ts';
import type { DeliveryEta } from '../src/eta/estimate.ts';
import { openTracking } from '../test/support/sse.ts';
import {
  apis,
  batch,
  docker,
  finish,
  launchWorker,
  postgres,
  start,
  until,
  urls,
  worker,
  type Actor,
  type Db,
} from './bench-stack.ts';
import {
  checkout,
  operations,
  poll,
  request,
  riderPath,
  transition,
} from './reliability-http.ts';

const [scenario, seedText, mode] = process.argv.slice(2);
const seed = Number(seedText);
const enabled = mode === 'on';
const capacity = scenario === 'single' ? 1 : 2;
const count = 100;
const total = 300;
// Distinct catchments keep the two directions together under nearest-rider
// dispatch. The contention fixture deliberately keeps ten riders per site.
const sites = scenario === 'nearby' || scenario === 'single' ? 10 : 100;
const errors: Record<string, number> = {};
const report: Record<string, unknown> = {
  scenario,
  seed,
  enabled,
  capacity,
  sites,
  operations,
};
const streams: Awaited<ReturnType<typeof openTracking>>[] = [];
const timings = {
  accept: [] as number[],
  confirm: [] as number[],
  route: [] as number[],
  snapshot: [] as number[],
  gps: [] as number[],
  partnerEta: [] as number[],
  waiting: [] as number[],
  completion: [] as number[],
};
function distribution(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p: number) =>
    Number(sorted[Math.ceil(p * sorted.length) - 1]?.toFixed(2));
  return {
    n: sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
  };
}
async function timed<T>(samples: number[], call: () => Promise<T>) {
  const at = performance.now();
  const result = await call();
  samples.push(performance.now() - at);
  return result;
}
type Stop = Point & { order_id: string; type: 'PICKUP' | 'DELIVERY' };
type Job = {
  id: string;
  buyer: Actor;
  store: Actor;
  pickup: Point;
  delivery: Point;
  onboard: boolean;
  index: number;
  stream: (typeof streams)[number];
};
type Rider = { actor: Actor; position: Point; seconds: number; work: Job[] };
const jobs = new Map<string, Job>();
let distance = 0,
  opportunities = 0,
  confirmed = 0,
  frames = 0;
const ping = (r: Rider) =>
  request(riderPath(r.actor) + '/location', r.actor, r.position);
async function next(job: Job, event: string) {
  for (;;) {
    const frame = await job.stream.next();
    assert.ok(frame);
    if (frame.event === 'heartbeat') continue;
    assert.equal(frame.data.order_id, job.id);
    if (
      frame.event === 'completed' ||
      (frame.event === 'status' && frame.data.status === 'PICKED_UP')
    )
      frames++;
    if (frame.event === event) return frame.data;
  }
}
async function accept(r: Rider) {
  const offers = (await poll(r.actor)).offers;
  assert.ok(offers.length <= capacity);
  for (const offer of offers) {
    const job = jobs.get(offer.order_id)!;
    const at = performance.now();
    await timed(timings.accept, () =>
      request(
        riderPath(r.actor) + '/offers/' + offer.offer_id + '/accept',
        r.actor,
      ),
    );
    const acceptedMs = performance.now() - at;
    r.work.push(job);
    await next(job, 'assignment');
    await next(job, 'location');
    const eta = (await next(job, 'eta')).eta as DeliveryEta;
    if (r.work.length === 2) {
      opportunities++;
      if (eta.shared_delivery) {
        confirmed++;
        timings.confirm.push(acceptedMs);
        const other = (await next(r.work[0]!, 'eta')).eta as DeliveryEta;
        assert.equal(other.shared_delivery, true);
        timings.partnerEta.push(performance.now() - at);
      } else {
        assert.equal(eta.reason, 'MULTIPLE_ASSIGNMENTS');
        await next(r.work[0]!, 'eta');
      }
    }
  }
}
async function drive(r: Rider) {
  while (r.work.length) {
    const route = await timed(timings.route, () =>
      request<{ next_stop: Stop | null; state: string }>(
        riderPath(r.actor) + '/route',
        r.actor,
        undefined,
        { get: true },
      ),
    );
    // The control can choose any nearest legal stop, including an early drop.
    const alternatives = r.work.map(
      (j) =>
        ({
          ...(j.onboard ? j.delivery : j.pickup),
          order_id: j.id,
          type: j.onboard ? 'DELIVERY' : 'PICKUP',
        }) as Stop,
    );
    const stop =
      route.next_stop ??
      alternatives.sort(
        (a, b) =>
          meters(r.position, a) - meters(r.position, b) ||
          jobs.get(a.order_id)!.index - jobs.get(b.order_id)!.index,
      )[0]!;
    const job = jobs.get(stop.order_id)!;
    assert.ok(r.work.includes(job));
    assert.equal(stop.type, job.onboard ? 'DELIVERY' : 'PICKUP');
    const leg = meters(r.position, stop);
    distance += leg;
    r.seconds += (leg * etaConfig.detourFactor) / etaConfig.defaultSpeedMps;
    r.position = { lat: stop.lat, lng: stop.lng };
    const sent = performance.now();
    await ping(r);
    await Promise.all(
      r.work.map(async (j) => {
        const loc = (await next(j, 'location')).location as Point;
        assert.ok(meters(loc, r.position) < 0.001);
        timings.gps.push(performance.now() - sent);
      }),
    );
    if (!job.onboard) {
      r.seconds += etaConfig.collectionSeconds;
      timings.waiting.push(r.seconds);
      await transition(job.id, r.actor, 'PICKED_UP');
      job.onboard = true;
      await next(job, 'status');
      await next(job, 'eta');
    } else {
      r.seconds += etaConfig.deliverySeconds;
      timings.completion.push(r.seconds);
      await transition(job.id, r.actor, 'DELIVERED');
      await next(job, 'completed');
      assert.equal(await job.stream.next(), null);
      r.work.splice(r.work.indexOf(job), 1);
    }
  }
}
async function reconcile(db: Db) {
  const result = await sql`
 WITH history AS (
 SELECT d.*,p.capacity FROM dispatch_offers d JOIN rider_profiles p ON p.actor_id=d.rider_id
 ), intervals AS (
 SELECT rider_id,slot,created_at,resolved_at,capacity,
 lag(resolved_at) OVER (PARTITION BY rider_id,slot ORDER BY created_at) AS previous_end FROM history
 ), pairs AS (
 SELECT r.*,a.rider_id AS ar,b.rider_id AS br,a.accepted_at AS aa,b.accepted_at AS ba,
 a.resolved_at AS ax,b.resolved_at AS bx, a.state AS sa,b.state AS sb
 FROM rider_routes r LEFT JOIN history a ON a.order_id=r.order_a AND a.accepted_at IS NOT NULL
 LEFT JOIN history b ON b.order_id=r.order_b AND b.accepted_at IS NOT NULL
 )
 SELECT (SELECT count(*)::int FROM orders) AS created,
 (SELECT count(*)::int FROM history WHERE accepted_at IS NOT NULL) AS accepted,
 (SELECT count(*)::int FROM orders WHERE status='DELIVERED') AS delivered,
 (SELECT count(*)::int FROM orders WHERE status='CANCELLED') AS cancelled,
 (SELECT count(*)::int FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED')) AS backlog,
 (SELECT count(*)::int FROM history WHERE slot_limit IS NOT NULL) AS occupied,
 (SELECT count(*)::int FROM (SELECT order_id FROM history WHERE accepted_at IS NOT NULL GROUP BY order_id HAVING count(*)>1) d) AS duplicates,
 (SELECT count(*)::int FROM intervals WHERE slot>capacity) AS capacity_violations,
 (SELECT count(*)::int FROM intervals WHERE previous_end>created_at) AS overlaps,
 (SELECT count(*)::int FROM orders o WHERE NOT EXISTS (SELECT FROM history h WHERE h.order_id=o.id AND h.state='COMPLETED' AND h.accepted_at IS NOT NULL)
 OR NOT EXISTS (SELECT FROM order_events e WHERE e.order_id=o.id AND e.status='DELIVERED')) AS orphans,
 (SELECT count(*)::int FROM pairs WHERE ar IS DISTINCT FROM rider_id OR br IS DISTINCT FROM rider_id OR greatest(aa,ba)>created_at OR least(ax,bx)<created_at) AS invalid_members,
 (SELECT count(*)::int FROM pairs WHERE state='ACTIVE') AS active,
 (SELECT count(*)::int FROM pairs WHERE state='DELIVERED' AND sa='COMPLETED' AND sb='COMPLETED') AS completed_pairs,
 (SELECT count(*)::int FROM pairs) AS batches,
 (SELECT sum((decision#>>'{selected,saving}')::float8) FROM pairs) AS planned_saving_m,
 (SELECT avg((decision#>>'{selected,delayA}')::float8+(decision#>>'{selected,delayB}')::float8)/2 FROM pairs) AS mean_delay_s,
 (SELECT max(greatest((decision#>>'{selected,delayA}')::float8,(decision#>>'{selected,delayB}')::float8)) FROM pairs) AS max_delay_s,
 (SELECT percentile_disc(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY extract(epoch FROM h.created_at-q.created_at)*1000) FROM history h JOIN dispatch_requests q USING(order_id)) AS offer_ms,
 (SELECT percentile_disc(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY extract(epoch FROM h.created_at-q.created_at)*1000)
 FROM history h JOIN dispatch_requests q USING(order_id) WHERE q.order_id=ANY(${[...jobs.values()].filter((j) => j.index < count * capacity).map((j) => j.id)}::uuid[])) AS initial_offer_ms
 `.execute(db);
  const checks = result.rows[0] as Record<string, unknown>;
  report.reconciliation = checks;
  for (const k of ['created', 'accepted', 'delivered'])
    assert.equal(checks[k], total);
  for (const k of [
    'cancelled',
    'backlog',
    'occupied',
    'duplicates',
    'capacity_violations',
    'overlaps',
    'orphans',
    'invalid_members',
    'active',
  ])
    assert.equal(checks[k], 0);
  for (const k of ['completed_pairs', 'batches'])
    assert.equal(checks[k], confirmed);
  assert.equal(frames, total * 2);
}
async function run(db: Db) {
  const { riders, customers, restaurants } = await request<
    Record<'riders' | 'restaurants' | 'customers', Actor[]>
  >('/api/eval/actors', undefined, {
    riders: count,
    customers: total,
    restaurants: sites,
    near: { lat: 0, lng: 0 },
    rider_capacity: capacity,
  });
  const stores = restaurants.map((actor, i) => ({
    actor,
    pickup: { lat: 0, lng: i * 0.08 },
  }));
  await batch(stores, async ({ actor, pickup }) => {
    await sql`UPDATE restaurant_profiles SET pickup_location=ST_Point(${pickup.lng},0,4326)::geography WHERE actor_id=${actor.id}`.execute(
      db,
    );
  });
  const fleet = riders.map((actor, i) => ({
    actor,
    position: { lat: -0.001, lng: stores[i % sites]!.pickup.lng },
    seconds: 0,
    work: [] as Job[],
  }));
  let state = seed;
  const random = () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
  const demand = customers.map((buyer, index) => {
    const store = stores[index % sites]!;
    const direction =
      scenario === 'opposite' || (scenario === 'mixed' && index % 10 < 5);
    const sign = direction && index >= 100 && index < 200 ? -1 : 1;
    const delivery = {
      lat: sign * (0.009 + random() * 0.0006),
      lng: store.pickup.lng,
    };
    return { buyer, store: store.actor, pickup: store.pickup, delivery, index };
  });
  report.step = 'checkout';
  await batch(demand, async (item) => {
    const id = await checkout(item.buyer, item.store, false, item.delivery);
    await transition(id, item.store, 'ACCEPTED');
    const stream = await timed(timings.snapshot, async () => {
      const opened = await openTracking(
        urls[item.index % 2]!,
        id,
        item.buyer.token,
      );
      streams.push(opened);
      assert.equal((await opened.next())?.event, 'snapshot');
      return opened;
    });
    jobs.set(id, { ...item, id, stream, onboard: false });
  });
  report.step = 'dispatch';
  const ordered = [...jobs.values()].sort((a, b) => a.index - b.index);
  await batch(fleet, async (r) => {
    await ping(r);
  });
  launchWorker(enabled);
  await sql`SELECT pg_stat_statements_reset()`.execute(db);
  const started = performance.now();
  for (let i = 0; i < total; i += count * capacity) {
    const wave = ordered.slice(i, i + count * capacity);

    report.wave = i;
    if (i === 0) {
      for (let j = 0; j < wave.length; j += count) {
        await batch(wave.slice(j, j + count), async (job) => {
          await transition(job.id, job.store, 'READY');
        });
        await until(
          async () =>
            (
              await sql`SELECT FROM dispatch_offers WHERE state='PENDING'`.execute(
                db,
              )
            ).rows.length ===
            j + count,
        );
      }
    }
    report.step = 'offers';
    await until(
      async () =>
        (
          await sql`SELECT FROM dispatch_offers WHERE state='PENDING'`.execute(
            db,
          )
        ).rows.length === wave.length,
    );
    report.step = 'accept';
    await batch(fleet, accept);
    assert.equal(
      fleet.reduce((sum, r) => sum + r.work.length, 0),
      wave.length,
    );
    if (i === 0) {
      const queued = ordered.slice(wave.length);
      await batch(queued, async (job) => {
        await transition(job.id, job.store, 'READY');
      });
      await until(
        async () =>
          (
            await sql`SELECT FROM dispatch_requests WHERE misses>0 AND assigned_at IS NULL`.execute(
              db,
            )
          ).rows.length === queued.length,
      );
      report.blocked = queued.length;
    }
    if (i === 0) {
      report.memory = docker(
        'stats',
        '--no-stream',
        '--format',
        '{{.MemUsage}}',
        ...apis,
        worker,
        postgres,
      ).split(/\r?\n/);
      report.sessions = (
        await sql`SELECT count(*)::int AS total,count(*) FILTER (WHERE application_name='tomato-tracking')::int AS listeners FROM pg_stat_activity WHERE backend_type='client backend'`.execute(
          db,
        )
      ).rows[0];
    }
    report.step = 'drive';
    await batch(fleet, drive);
  }
  report.wallMs = performance.now() - started;
  report.travel = {
    distance,
    distancePerOrder: distance / total,
    opportunities,
    confirmed,
    frames,
    sharedPercent: (confirmed * 200) / total,
  };
  report.timings = Object.fromEntries(
    Object.entries(timings).map(([key, values]) => [key, distribution(values)]),
  );
  report.step = 'reconcile';
  await reconcile(db);
  report.queries = (
    await sql`SELECT sum(calls)::int AS calls,sum(calls) FILTER(WHERE query LIKE '%WITH ORDINALITY AS requested%')::int AS states,
 sum(calls) FILTER(WHERE query LIKE '%INSERT INTO rider_locations AS current%')::int AS gps,
 sum(calls) FILTER(WHERE query LIKE '%FROM rider_routes%')::int AS routes FROM pg_stat_statements`.execute(
      db,
    )
  ).rows[0];
  const logs = [...apis, worker].map((name) => docker('logs', name)).join('\n');
  errors.logged = logs.match(/"level":(50|60)/g)?.length ?? 0;
  if (!errors.logged) delete errors.logged;
  const rejected: Record<string, number> = {};
  for (const line of logs.split(/\r?\n/)) {
    if (!line.includes('"event":"rejected"')) continue;
    const reasons = JSON.parse(line).batching.rejections as string[];
    for (const reason of reasons)
      rejected[reason] = (rejected[reason] ?? 0) + 1;
  }
  report.rejections = rejected;
  if (enabled && scenario === 'opposite') assert.equal(confirmed, 0);
  if (enabled && scenario === 'mixed') assert.equal(confirmed, 50);
}
let db: Db | undefined;
try {
  assert.ok(['nearby', 'mixed', 'opposite', 'single'].includes(scenario!));
  assert.ok(
    Number.isInteger(seed) && seed > 0 && ['on', 'off'].includes(mode!),
  );
  db = await start(false, enabled, true);
  await run(db);
} catch (err) {
  errors.verification = 1;
  report.failure = err instanceof Error ? err.name : 'UnknownError';
  report.location =
    err instanceof Error
      ? err.stack
          ?.split('\n')
          .filter((line) => line.trim().startsWith('at '))
          .slice(0, 3)
      : undefined;
} finally {
  for (const stream of streams) stream.close();
  await db?.destroy();
  finish(report, errors, true);
}
