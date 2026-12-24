import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { plan, type Point } from '../src/batching/planner.ts';
import { workload } from '../src/batching/service.ts';
import { guidance } from '../src/batching/routes.ts';
import { seedDemoAccounts } from '../src/identity/demo-accounts.ts';
import { roles } from '../src/identity/model.ts';
import {
  apis,
  worker,
  port,
  urls,
  docker,
  until,
  launchWorker,
  start,
  finish,
  type Db,
  type Actor,
} from './bench-stack.ts';
import {
  checkout,
  request,
  poll,
  riderPath,
  transition,
  operations,
} from './reliability-http.ts';

const point = (lng: number) => ({ lat: 0, lng });
const origin = point(-0.001),
  pickup = point(0),
  dropA = point(0.009),
  dropB = point(0.01);
const errors: Record<string, number> = {};
const report: Record<string, unknown> = { operations };
function check(value: boolean, step: string) {
  if (!value) {
    errors[step] = 1;
    throw new Error('Batch verification failed');
  }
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

async function fixture(
  db: Db,
  capacity: number,
  destinations: Point[],
  lng: number,
) {
  const { riders, customers, restaurants } = await request<
    Record<'riders' | 'restaurants' | 'customers', Actor[]>
  >('/api/eval/actors', undefined, {
    riders: 1,
    customers: destinations.length,
    restaurants: 1,
    near: point(lng),
    rider_capacity: capacity,
  });
  const rider = riders[0]!,
    store = restaurants[0]!;
  // Fix the synthetic restaurant before checkout. The order snapshots come from HTTP.
  await sql`UPDATE restaurant_profiles SET pickup_location=ST_Point(${lng},0,4326)::geography WHERE actor_id=${store.id}`.execute(
    db,
  );
  await request(riderPath(rider) + '/location', rider, point(lng + origin.lng));
  const ids: string[] = [];
  const pending = async () => (await poll(rider)).offers;
  for (const [i, destination] of destinations.entries()) {
    const id = await checkout(customers[i]!, store, false, destination);
    await transition(id, store, 'ACCEPTED');
    await transition(id, store, 'READY');
    ids.push(id);
    // Establish actual offer order before exercising reverse acceptance.
    if (i === 0) await until(async () => (await pending())[0]?.order_id === id);
  }
  const read = () =>
    request<{
      state: string;
      route_id: string;
      version: number;
      stops: { order_id: string; type: string }[];
      remaining_meters: number;
      remaining_seconds: number;
    }>(riderPath(rider) + '/route', rider, undefined, { get: true });
  await until(async () => (await pending()).length === capacity);
  const offers = await pending();
  check((await read()).state === 'NONE', 'pendingPrivacy');
  if (capacity === 1) {
    await until(
      async () =>
        (
          await sql`SELECT FROM dispatch_requests WHERE order_id=${ids[1]} AND misses>0`.execute(
            db,
          )
        ).rows.length === 1,
    );
    check((await pending()).length === 1, 'capacityOne');
    return { rider, ids, read };
  }
  check(
    offers[0]!.order_id === ids[0] && offers[1]!.order_id === ids[1],
    'offerOrder',
  );
  for (const offer of offers.reverse())
    await request(
      riderPath(rider) + '/offers/' + offer.offer_id + '/accept',
      rider,
    );
  return { rider, ids, read };
}

async function measure(db: Db, rider: string, id: string) {
  const query = workload(rider, id);
  const rows = (await query.execute(db)).rows;
  const a = rows.find((row) => row.id === id)!,
    b = rows.find((row) => row.id !== id)!;
  const result = plan(a.start!, a, b);
  const saved = await db
    .selectFrom('rider_routes')
    .selectAll()
    .where('rider_id', '=', rider)
    .executeTakeFirstOrThrow();
  check(
    saved.order_a === a.id &&
      saved.order_b === b.id &&
      saved.meters === result.selected?.distance,
    'decision',
  );
  const round = (value: number) => Number(value.toFixed(2));
  const table = result.evaluated.map((row) => ({
    sequence: row.stops.join(' '),
    meters: round(row.distance),
    seconds: round(row.duration),
    delayA: round(row.delayA),
    delayB: round(row.delayB),
    decision: row.reason,
  }));
  const example = {
    rider: a.start,
    pickupA: a.pickup,
    pickupB: b.pickup,
    deliveryA: a.delivery,
    deliveryB: b.delivery,
    baseline: round(result.baseline),
    combined: round(saved.meters),
    saving: round(result.selected!.saving),
    selected: saved.stops,
    table,
  };
  console.log('Synthetic geographic estimates, metres and seconds', example);
  console.table(table);
  report.example = example;
  for (let i = 0; i < 1000; i++) plan(origin, a, b);
  const start = performance.now();
  for (let i = 0; i < 50000; i++) plan(origin, a, b);
  report.plannerMicroseconds = round(
    ((performance.now() - start) * 1000) / 50000,
  );
  // Disposable history exercises the partial index without changing active work.
  await sql`INSERT INTO rider_routes (rider_id,order_a,order_b,state,stops,meters,seconds,decision)
    SELECT rider_id,order_a,order_b,'DELIVERED',ARRAY[]::text[],0,0,'{}' FROM rider_routes
    CROSS JOIN generate_series(1,20000) WHERE state='ACTIVE';
    ANALYZE rider_routes`.execute(db);
  for (const [name, statement] of [
    ['workload', query],
    ['guidance', guidance(rider)],
  ] as const) {
    const lines = await sql<{
      'QUERY PLAN': string;
    }>`EXPLAIN (ANALYZE,BUFFERS) ${statement}`.execute(db);
    report[name] = lines.rows
      .map((row) => row['QUERY PLAN'])
      .filter((line) => /rider_routes|dispatch_live|Execution Time/.test(line));
  }
  await sql`DELETE FROM rider_routes WHERE state='DELIVERED'`.execute(db);
}

async function run(db: Db) {
  const operator = await admin(db);
  const active = await fixture(db, 2, [dropB, dropA], pickup.lng);
  const initial = await active.read();
  check(initial.state === 'ACTIVE' && initial.stops.length === 4, 'formation');
  await measure(db, active.rider.id, active.ids[1]!);
  docker('restart', ...apis, worker);
  // Docker may reassign ephemeral host ports when a container restarts.
  for (const [i, api] of apis.entries())
    urls[i] = 'http://' + port(api, '3000');
  for (const url of urls)
    await until(async () => (await fetch(url + '/ready')).ok);
  const recovered = await active.read();
  report.recovered = recovered;
  check(JSON.stringify(recovered) === JSON.stringify(initial), 'restart');
  for (const stop of initial.stops)
    await transition(
      stop.order_id,
      active.rider,
      stop.type === 'PICKUP' ? 'PICKED_UP' : 'DELIVERED',
    );
  check((await active.read()).state === 'NONE', 'completion');
  const cancelled = await fixture(db, 2, [point(0.109), point(0.11)], 0.1);
  check((await cancelled.read()).state === 'ACTIVE', 'secondPair');
  await transition(cancelled.ids[0]!, operator, 'CANCELLED');
  const remaining = await cancelled.read();
  check(
    remaining.state === 'INDEPENDENT' && !remaining.stops.length,
    'cancellation',
  );
  await transition(cancelled.ids[1]!, cancelled.rider, 'PICKED_UP');
  await transition(cancelled.ids[1]!, cancelled.rider, 'DELIVERED');
  const opposite = await fixture(db, 2, [point(0.209), point(0.191)], 0.2);
  check((await opposite.read()).state === 'INDEPENDENT', 'opposite');
  for (const id of opposite.ids) {
    await transition(id, opposite.rider, 'PICKED_UP');
    await transition(id, opposite.rider, 'DELIVERED');
  }
  const single = await fixture(db, 1, [point(0.309), point(0.31)], 0.3);
  await transition(single.ids[1]!, operator, 'CANCELLED');
  const [offer] = (await poll(single.rider)).offers;
  await request(
    riderPath(single.rider) + '/offers/' + offer!.offer_id + '/accept',
    single.rider,
  );
  await transition(offer!.order_id, single.rider, 'PICKED_UP');
  await transition(offer!.order_id, single.rider, 'DELIVERED');
  const state = (
    await sql<{
      occupied: number;
      delivered: number;
      cancelled: number;
      payments: number;
      active: number;
    }>`
    SELECT (SELECT count(*)::int FROM dispatch_offers WHERE slot_limit IS NOT NULL) AS occupied,
      (SELECT count(*)::int FROM orders WHERE status='DELIVERED') AS delivered,
      (SELECT count(*)::int FROM orders WHERE status='CANCELLED') AS cancelled,
      (SELECT count(*)::int FROM payment_events) AS payments,
      (SELECT count(*)::int FROM rider_routes WHERE state='ACTIVE') AS active`.execute(
      db,
    )
  ).rows[0]!;
  const history = await db
    .selectFrom('rider_routes')
    .select(['state', 'version'])
    .orderBy('created_at')
    .execute();
  report.final = { ...state, history };
  check(
    state.occupied === 0 &&
      state.delivered === 6 &&
      state.cancelled === 2 &&
      state.payments === 8 &&
      !state.active &&
      history.length === 2 &&
      history[0]?.state === 'DELIVERED' &&
      history[1]?.state === 'CANCELLED',
    'finalState',
  );
}

let db: Db | undefined;
try {
  db = await start(false, true);
  launchWorker(true);
  await run(db);
} catch (error) {
  errors.failed = 1;
  console.error(
    'Failed checks',
    Object.keys(errors),
    error instanceof Error ? error.name : 'Unknown',
  );
  console.error(
    'Batching smoke failed. Check local Docker, image and invariant counts.',
  );
} finally {
  await db?.destroy();
  finish(report, errors, true);
}
