import { strict as assert } from 'node:assert';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { sql } from 'kysely';
import { effectiveRiderSpeed, type DeliveryEta } from '../src/eta/estimate.ts';
import {
  readTrackingStates,
  trackingEtaInput,
  trackingStateQuery,
} from '../src/tracking/state.ts';
import { sign } from '../test/support/payment.ts';
import { openTracking, type SseFrame } from '../test/support/sse.ts';
import {
  apis,
  batch,
  connectDatabase,
  docker,
  finish,
  launchWorker,
  port,
  postgres,
  start,
  until,
  urls,
  type Actor,
  type Db,
} from './bench-stack.ts';
import {
  poll,
  provision,
  request,
  riderPath,
  transition,
} from './reliability-http.ts';

type Stream = Awaited<ReturnType<typeof openTracking>>;
const processCount = process.argv[2] === '300' ? 300 : 100;
const batching = process.argv.includes('--batching');
const rounds = 13;
const readers: Stream[] = [];
const report: Record<string, unknown> = {
  phase: batching ? '8B' : '6B',
  subscribers: processCount,
  riders: 100,
  rounds,
  durationSeconds: 60,
};
const errors: Record<string, number> = {};
let db: Db | undefined;
let step = 'startup';

function percentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (p: number) =>
    Number(sorted[Math.ceil(p * sorted.length) - 1]?.toFixed(2));
  return {
    samples: sorted.length,
    p50: pick(0.5),
    p95: pick(0.95),
    p99: pick(0.99),
  };
}

async function order(
  buyer: Actor,
  store: Actor,
  delivery_location?: { lat: number; lng: number },
) {
  return (
    await request<{ id: string }>(
      '/api/orders',
      buyer,
      {
        restaurant_id: store.id,
        total: 100,
        ...(delivery_location ? { delivery_location } : {}),
      },
      { headers: { 'idempotency-key': randomUUID() }, api: 1 },
    )
  ).id;
}

async function pay(id: string) {
  const event = {
    id: randomUUID(),
    type: 'payment.succeeded',
    data: { order_id: id, amount: 100 },
  };
  await request('/api/payments/webhook', undefined, event, {
    api: 1,
    headers: { 'x-signature': sign(Buffer.from(JSON.stringify(event))) },
  });
}

async function ping(rider: Actor, lat: number, lng: number, api: number) {
  return request<{ received_at: string }>(
    riderPath(rider) + '/location',
    rider,
    { lat, lng },
    { api },
  );
}

async function takeOffer(rider: Actor, id?: string) {
  let offer: Awaited<ReturnType<typeof poll>>['offers'][number] | undefined;
  await until(async () => {
    offer = (await poll(rider)).offers.find(
      (item) => !id || item.order_id === id,
    );
    return !!offer;
  });
  await request(
    riderPath(rider) + '/offers/' + offer!.offer_id + '/accept',
    rider,
    {},
    { api: 1 },
  );
  return offer!.order_id;
}

async function expectFrame(stream: Stream, name: string, timeoutMs?: number) {
  let frame = await stream.next(timeoutMs);
  while (
    frame?.event === 'heartbeat' ||
    (frame?.event === 'eta' && name !== 'eta')
  )
    frame = await stream.next(timeoutMs);
  assert.equal(frame?.event, name);
  return frame!;
}

async function smoke(database: Db) {
  const {
    customers: [buyer],
    restaurants: [store],
    riders: [rider],
  } = await provision(1, 1, 1);
  const {
    rows: [pickup],
  } = await sql<{ lat: number; lng: number }>`
    SELECT ST_Y(pickup_location::geometry) AS lat, ST_X(pickup_location::geometry) AS lng
    FROM restaurant_profiles WHERE actor_id = ${store!.id}
  `.execute(database);
  const delivery = { lat: pickup!.lat + 0.012, lng: pickup!.lng };
  const id = await order(buyer!, store!, delivery);
  const evidence: object[] = [];
  report.etaWorkflow = evidence;
  async function record(frame: SseFrame, stage: DeliveryEta['stage']) {
    const eta = frame.data.eta as DeliveryEta;
    assert.equal(eta.stage, stage);
    const [row] = await readTrackingStates(database, [
      { orderId: id, actorId: buyer!.id },
    ]);
    const input = trackingEtaInput(row!.state!);
    const speed = effectiveRiderSpeed(input);
    evidence.push({
      stage,
      event: frame.event,
      reason: eta.reason,
      remainingGeographicMeters:
        eta.method === 'GEOGRAPHIC_ESTIMATE'
          ? Math.round(
              (input.riderLegMeters ?? 0) + (input.deliveryMeters ?? 0),
            )
          : null,
      effectiveRiderSpeedMps:
        eta.method === 'GEOGRAPHIC_ESTIMATE' ? speed.speedMps : null,
      speedSource: eta.method === 'GEOGRAPHIC_ESTIMATE' ? speed.source : null,
      remainingSeconds: eta.remaining_seconds,
      arrival: eta.estimated_arrival_at,
      confidence: eta.confidence,
    });
    return eta;
  }
  const opened = await openTracking(urls[0]!, id, buyer!.token);
  readers.push(opened);
  const initial = await expectFrame(opened, 'snapshot');
  assert.equal(initial.data.status, 'PLACED');
  assert.equal(initial.data.location, null);
  assert.equal(
    (await record(initial, 'AWAITING_PAYMENT')).reason,
    'PAYMENT_REQUIRED',
  );
  await pay(id);
  assert.equal(
    (await expectFrame(opened, 'payment')).data.payment_status,
    'SUCCEEDED',
  );
  await record(await expectFrame(opened, 'eta'), 'AWAITING_ACCEPTANCE');
  for (const [state, stage] of [
    ['ACCEPTED', 'PREPARING'],
    ['READY', 'AWAITING_RIDER'],
  ] as const) {
    await transition(id, store!, state, { api: 1 });
    assert.equal((await expectFrame(opened, 'status')).data.status, state);
    await record(await expectFrame(opened, 'eta'), stage);
  }
  await ping(rider!, pickup!.lat - 0.0017, pickup!.lng, 1);
  await takeOffer(rider!, id);
  assert.equal(
    (await expectFrame(opened, 'assignment')).data.rider_id,
    rider!.id,
  );
  await expectFrame(opened, 'location');
  const assigned = await record(
    await expectFrame(opened, 'eta'),
    'TO_RESTAURANT',
  );
  for (const offset of [0.00115, 0.0006]) {
    await wait(5000);
    const lat = pickup!.lat - offset;
    const receipt = await ping(rider!, lat, pickup!.lng, 1);
    assert.deepEqual((await expectFrame(opened, 'location')).data.location, {
      lat,
      lng: pickup!.lng,
      received_at: receipt.received_at,
    });
  }
  const approaching = await record(
    await expectFrame(opened, 'eta'),
    'TO_RESTAURANT',
  );
  assert.equal(approaching.confidence, 'MEDIUM');
  assert.ok(approaching.remaining_seconds! < assigned.remaining_seconds!);
  opened.close();
  const resumed = await openTracking(urls[1]!, id, buyer!.token, initial.id);
  readers.push(resumed);
  await expectFrame(resumed, 'status');
  await expectFrame(resumed, 'status');
  const recovered = await expectFrame(resumed, 'snapshot');
  assert.equal(
    (recovered.data.location as { lat: number }).lat,
    pickup!.lat - 0.0006,
  );
  await record(recovered, 'TO_RESTAURANT');
  await transition(id, rider!, 'PICKED_UP', { api: 0 });
  assert.equal((await expectFrame(resumed, 'status')).data.status, 'PICKED_UP');
  const picked = await record(await expectFrame(resumed, 'eta'), 'TO_CUSTOMER');
  await wait(10_000);
  await ping(rider!, pickup!.lat + 0.0008, pickup!.lng, 0);
  await expectFrame(resumed, 'location');
  const closer = await record(await expectFrame(resumed, 'eta'), 'TO_CUSTOMER');
  assert.ok(closer.remaining_seconds! < picked.remaining_seconds!);
  // Set up a receipt approaching its real expiry, then wait for the gateway
  // to observe expiry pass without a ping.
  await sql`UPDATE rider_locations SET received_at = statement_timestamp() - interval '58 seconds',
    movement_at = statement_timestamp() - interval '58 seconds', speed_mps = NULL, speed_samples = 0
    WHERE rider_id = ${rider!.id}`.execute(database);
  let location = await expectFrame(resumed, 'location');
  if (location.data.location_fresh)
    location = await expectFrame(resumed, 'location');
  assert.equal(location.data.location, null);
  assert.equal(
    (await record(await expectFrame(resumed, 'eta'), 'TO_CUSTOMER')).reason,
    'RIDER_OFFLINE',
  );
  await ping(rider!, pickup!.lat + 0.00085, pickup!.lng, 0);
  assert.equal(
    (await expectFrame(resumed, 'location')).data.location_fresh,
    true,
  );
  await record(await expectFrame(resumed, 'eta'), 'TO_CUSTOMER');
  await transition(id, rider!, 'DELIVERED', { api: 0 });
  const completed = await expectFrame(resumed, 'completed');
  assert.equal(completed.data.status, 'DELIVERED');
  assert.equal((await record(completed, 'DELIVERED')).remaining_seconds, 0);
  await ping(rider!, 23.0204, 72.57, 0);
  assert.equal(await resumed.next(), null);
  report.httpWorkflow =
    'passed across two production APIs and standalone worker';
}

async function outage() {
  const {
    customers: [buyer],
    restaurants: [store],
  } = await provision(0, 1, 1);
  const id = await order(buyer!, store!);
  const stream = await openTracking(urls[0]!, id, buyer!.token);
  readers.push(stream);
  const snapshot = await expectFrame(stream, 'snapshot');
  docker('stop', '--time', '5', postgres);
  try {
    let closed = await stream.next(20_000);
    while (closed?.event === 'heartbeat') closed = await stream.next(20_000);
    assert.equal(closed?.event, 'stream_closed');
    assert.equal(closed.data.reason, 'unavailable');
    assert.equal(await stream.next(), null);
  } finally {
    docker('start', postgres);
  }
  await until(async () => (await fetch(urls[0]! + '/ready')).ok);
  const recovered = await openTracking(urls[0]!, id, buyer!.token, snapshot.id);
  readers.push(recovered);
  await expectFrame(recovered, 'snapshot');
  await pay(id);
  // The listener may still be backing off, which leaves the ten-second
  // reconciliation to deliver this change.
  assert.equal(
    (await expectFrame(recovered, 'payment', 15_000)).data.payment_status,
    'SUCCEEDED',
  );
  recovered.close();
  report.databaseRestart =
    'failed closed and recovered persisted state and live delivery';
}

async function prepare(database: Db) {
  const center = { lat: 24, lng: 73 };
  const {
    riders,
    restaurants: [store],
    customers,
  } = await request<Record<'riders' | 'restaurants' | 'customers', Actor[]>>(
    '/api/eval/actors',
    undefined,
    {
      riders: 100,
      customers: batching ? 200 : 100,
      restaurants: 1,
      rider_capacity: batching ? 2 : 1,
      near: center,
    },
  );
  const buyers = new Map<string, Actor>();
  await batch(riders, async (rider) => {
    await ping(rider, center.lat, center.lng, 1);
  });
  const pickup = (
    await sql<{
      lat: number;
      lng: number;
    }>`SELECT ST_Y(pickup_location::geometry) AS lat, ST_X(pickup_location::geometry) AS lng FROM restaurant_profiles WHERE actor_id=${store!.id}`.execute(
      database,
    )
  ).rows[0]!;
  await batch(customers, async (buyer, i) => {
    const id = await order(
      buyer,
      store!,
      batching
        ? { lat: pickup.lat + 0.01 + (i % 2) * 0.0001, lng: pickup.lng }
        : undefined,
    );
    buyers.set(id, buyer);
    await pay(id);
    await transition(id, store!, 'ACCEPTED', { api: 1 });
    await transition(id, store!, 'READY', { api: 1 });
  });
  const ids: string[] = [];
  await batch(riders, async (rider, i) => {
    ids[i] = await takeOffer(rider);
  });
  assert.equal(new Set(ids).size, 100);
  const partners: string[] = [];
  if (batching) {
    await batch(riders, async (rider, i) => {
      partners[i] = await takeOffer(rider);
    });
    const active =
      await sql`SELECT id FROM rider_routes WHERE state='ACTIVE'`.execute(
        database,
      );
    assert.equal(active.rows.length, 100);
    report.confirmed = active.rows.length;
  }
  return { riders, ids, buyers, center, partners };
}

async function samplePools(database: Db, addresses: string[]) {
  return (
    await sql<{ total: number; active: number; listeners: number }>`
    SELECT count(*) FILTER (WHERE application_name <> 'tomato-tracking')::int AS total,
      count(*) FILTER (WHERE state = 'active' AND application_name <> 'tomato-tracking')::int AS active,
      count(*) FILTER (WHERE application_name = 'tomato-tracking')::int AS listeners
    FROM pg_stat_activity WHERE host(client_addr) = ANY(${addresses}::text[])
  `.execute(database)
  ).rows[0]!;
}

async function measure(database: Db) {
  const { riders, ids, buyers, center, partners } = await prepare(database);
  const planKeys = ids
    .slice(0, 64)
    .map((id) => ({ orderId: id, actorId: buyers.get(id)!.id }));
  if (batching) {
    await sql`INSERT INTO rider_routes (rider_id,order_a,order_b,state,stops,meters,seconds,decision)
      SELECT rider_id,order_a,order_b,'DELIVERED',ARRAY[]::text[],0,0,'{}' FROM rider_routes
      CROSS JOIN generate_series(1,200) WHERE state='ACTIVE';
      INSERT INTO dispatch_offers (order_id,rider_id,attempt,slot,created_at,expires_at,state,resolved_at)
      SELECT order_id,rider_id,i+1,slot,created_at-interval '1 day',expires_at-interval '1 day','EXPIRED',expires_at-interval '1 day'
      FROM dispatch_offers CROSS JOIN generate_series(1,100) i WHERE state='ACCEPTED';
      ANALYZE orders; ANALYZE rider_routes; ANALYZE dispatch_offers; SELECT pg_stat_statements_reset()`.execute(
      database,
    );
  }
  const query = trackingStateQuery(planKeys);
  const plan = await database.transaction().execute(async (tx) => {
    await query.execute(tx);
    const result = await sql<{ 'QUERY PLAN': string }>`
      EXPLAIN (ANALYZE, BUFFERS) ${query}
    `.execute(tx);
    return result.rows.map((row) => row['QUERY PLAN']);
  });
  report.readPlan64 = plan.filter(
    (line) =>
      /Scan|Execution Time|Planning Time/.test(line) &&
      !line.includes('Filter:'),
  );
  const addresses = apis.map((api) =>
    docker(
      'inspect',
      '--format',
      '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
      api,
    ),
  );
  const sockets = await Promise.allSettled(
    Array.from({ length: processCount }, async (_, i) => {
      const rider = i % 100;
      const port = (rider + Math.floor(i / 100)) % 2;
      const id = ids[rider]!;
      const started = performance.now();
      const stream = await openTracking(urls[port]!, id, buyers.get(id)!.token);
      readers.push(stream);
      const first = await expectFrame(stream, 'snapshot');
      const ms = performance.now() - started;
      assert.equal(first.data.order_id, id);
      assert.equal(first.data.rider_id, riders[rider]?.id);
      assert.equal((first.data.eta as DeliveryEta).stage, 'TO_RESTAURANT');
      return { stream, ms, rider, id, port };
    }),
  );
  const active = sockets.flatMap((result) =>
    result.status === 'fulfilled' ? [result.value] : [],
  );
  report.established = active.length;
  report.firstSnapshotMs = percentiles(active.map((item) => item.ms));
  assert.equal(active.length, processCount);

  async function ordinaryRead(i: number) {
    const id = ids[i % 100]!;
    const started = performance.now();
    await request(`/api/orders/${id}`, buyers.get(id), undefined, {
      get: true,
    });
    return performance.now() - started;
  }
  const baseline: number[] = [];
  for (let i = 0; i < 30; i++) baseline.push(await ordinaryRead(i));
  report.ordinaryBaselineMs = percentiles(baseline);
  const starts = riders.map(() => new Map<number, number>());
  const confirmations = riders.map(() => new Map<number, number>());
  const latency: Array<{
    elapsed: number;
    received: number;
    rider: number;
    lat: number;
  }> = [];
  const poolSamples: Awaited<ReturnType<typeof samplePools>>[] = [];
  const memorySamples: unknown[] = [];
  const ordinary: number[] = [];
  const collecting = new AbortController();
  const sampling = (async () => {
    let i = 0;
    while (!collecting.signal.aborted) {
      poolSamples.push(await samplePools(database, addresses));
      ordinary.push(await ordinaryRead(i++));
      await wait(500, undefined, { signal: collecting.signal }).catch(
        () => undefined,
      );
    }
  })().catch(() => {
    errors.sampling = 1;
  });
  const stats = promisify(execFile);
  const memory = async () => {
    const { stdout } = await stats('docker', [
      'stats',
      '--no-stream',
      '--format',
      '{{.Name}} {{.MemUsage}}',
      ...apis,
      postgres,
    ]);
    memorySamples.push(
      Object.fromEntries(
        stdout
          .trim()
          .split(/\r?\n/)
          .map((line) => {
            const space = line.indexOf(' ');
            const role = line.startsWith(`${apis[0]} `)
              ? 'apiA'
              : line.startsWith(`${apis[1]} `)
                ? 'apiB'
                : 'postgres';
            return [role, line.slice(space + 1)];
          }),
      ),
    );
  };
  const partnerPickup = new Map<number, number>();
  const routeChanges: number[] = [];
  const routeSamples = new Set<number>();
  let lifecycle = 0;
  let etaEvents = 0;
  const etaMovementLatency: number[] = [];
  let prematurelyClosed = 0;
  const consumers = active.map(async ({ stream, rider, id }, i) => {
    // One real client leaves the response reader idle for the first three waves.
    if (i === 0) await wait(12_000);
    let precedingPing: { started: number; receiptMs: number } | undefined;
    let previousStage: DeliveryEta['stage'] = 'TO_RESTAURANT';
    try {
      for (;;) {
        const frame = await stream.next(18_000);
        if (!frame) break;
        if (frame.event === 'heartbeat') continue;
        assert.equal(frame.data.order_id, id);
        if (frame.event === 'location') {
          const received = performance.now();
          const location = frame.data.location as {
            lat: number;
            received_at: string;
          } | null;
          const lat = location?.lat;
          const began = lat === undefined ? undefined : starts[rider]?.get(lat);
          precedingPing =
            began === undefined
              ? undefined
              : {
                  started: began,
                  receiptMs: Date.parse(location!.received_at),
                };
          if (lat !== undefined && began !== undefined)
            latency.push({ elapsed: received - began, received, rider, lat });
        } else if (frame.event === 'eta') {
          const eta = frame.data.eta as DeliveryEta;
          etaEvents++;
          const changedAt = partnerPickup.get(rider);
          if (
            changedAt !== undefined &&
            eta.shared_delivery &&
            eta.stage === 'TO_CUSTOMER' &&
            !routeSamples.has(i)
          ) {
            // The previous ping may have produced a location without an ETA.
            // This isolated window starts a second after the last GPS wave.
            routeSamples.add(i);
            routeChanges.push(performance.now() - changedAt);
            precedingPing = undefined;
          }
          // Correlate same-stage ETA with the immediately preceding fix only
          // when the DB sample is within one second of the fix's receipt.
          const sampleLagMs =
            Date.parse(eta.updated_at) - (precedingPing?.receiptMs ?? 0);
          if (
            eta.stage === previousStage &&
            precedingPing &&
            sampleLagMs >= 0 &&
            sampleLagMs <= 1000
          )
            etaMovementLatency.push(performance.now() - precedingPing.started);
          previousStage = eta.stage;
          precedingPing = undefined;
        } else if (frame.event === 'status' || frame.event === 'completed') {
          precedingPing = undefined;
          lifecycle++;
          if (frame.event === 'completed') {
            assert.equal((frame.data.eta as DeliveryEta).remaining_seconds, 0);
            assert.equal(await stream.next(), null);
            return;
          }
        } else throw new Error('Unexpected tracking frame');
      }
    } catch {
      prematurelyClosed++;
      return;
    }
    prematurelyClosed++;
  });

  const began = performance.now();
  const memoryFirst = memory().catch(() => {
    errors.memory = 1;
  });
  let midway: Promise<void> | undefined;
  try {
    for (let round = 0; round < rounds; round++) {
      await wait(Math.max(0, began + round * 5000 - performance.now()));
      if (round === 6)
        midway = memory().catch(() => {
          errors.memory = 1;
        });
      const lat = center.lat + (round + 1) / 10_000;
      await batch(riders, async (rider, i) => {
        starts[i]!.set(lat, performance.now());
        await ping(rider, lat, center.lng, 1 - (i % 2));
        confirmations[i]!.set(lat, performance.now());
      });
      if (batching && round === 4) {
        await wait(1000);
        await batch(riders, async (rider, i) => {
          partnerPickup.set(i, performance.now());
          await transition(partners[i]!, rider, 'PICKED_UP', {
            api: 1 - (i % 2),
          });
        });
        await wait(1000);
        partnerPickup.clear();
      }
      if (round === 2)
        await batch(riders, async (rider, i) => {
          await transition(ids[i]!, rider, 'PICKED_UP', { api: 1 - (i % 2) });
        });
    }
    await wait(500);
    await batch(riders, async (rider, i) => {
      await transition(ids[i]!, rider, 'DELIVERED', { api: 1 - (i % 2) });
    });
    await Promise.all(consumers);
    if (batching) {
      await batch(riders, async (rider, i) => {
        await transition(partners[i]!, rider, 'DELIVERED');
      });
      report.routeChanges = percentiles(routeChanges);
      assert.equal(routeChanges.length, processCount);
      report.statements = (
        await sql`SELECT count(*)::int AS fingerprints,sum(calls)::int AS calls,
        sum(calls) FILTER (WHERE query LIKE '%WITH ORDINALITY AS requested%')::int AS state_reads,
        sum(calls) FILTER (WHERE query LIKE '%INSERT INTO rider_locations AS current%')::int AS gps_writes
        FROM pg_stat_statements`.execute(database)
      ).rows[0];
    }
  } finally {
    collecting.abort();
    await Promise.allSettled([sampling, memoryFirst, midway]);
  }
  report.observed = {
    durationMs: Number((performance.now() - began).toFixed(2)),
    expectedLocations: processCount * rounds,
    locations: latency.length,
    gpsWrites: confirmations.reduce((count, rider) => count + rider.size, 0),
    etaEvents,
    pingStartToEtaMs: etaMovementLatency.length
      ? percentiles(etaMovementLatency)
      : null,
    coalescedOrUnobservedLocations: processCount * rounds - latency.length,
    expectedLifecycle: 2 * processCount,
    lifecycle,
    prematureDisconnects: prematurelyClosed,
    slowReader: 'one paused reader for 12 seconds during the same workload',
    pingStartToDeliveryMs: percentiles(latency.map((sample) => sample.elapsed)),
    confirmedHttpToDeliveryMs: percentiles(
      latency.map(
        (sample) =>
          sample.received - confirmations[sample.rider]!.get(sample.lat)!,
      ),
    ),
    ordinaryDuringMs: percentiles(ordinary),
    poolPeak: {
      total: Math.max(...poolSamples.map((row) => row.total)),
      active: Math.max(...poolSamples.map((row) => row.active)),
      listeners: Math.max(...poolSamples.map((row) => row.listeners)),
    },
    memorySamples,
    afterTerminal: await samplePools(database, addresses),
  };
  assert.equal(prematurelyClosed, 0);
  assert.equal(lifecycle, 2 * processCount);
  assert.ok(etaEvents >= processCount);
  assert.ok(latency.length >= processCount * (rounds - 1));
}

async function shutdown(database: Db) {
  const {
    customers: [buyer],
    restaurants: [store],
  } = await provision(0, 1, 1);
  const id = await order(buyer!, store!);
  const active = await openTracking(urls[0]!, id, buyer!.token);
  readers.push(active);
  const snapshot = await expectFrame(active, 'snapshot');
  const stop = promisify(execFile)('docker', [
    'stop',
    '--time',
    '10',
    apis[0]!,
  ]);
  const started = performance.now();
  assert.deepEqual((await expectFrame(active, 'stream_closed')).data, {
    reason: 'shutdown',
  });
  assert.equal(await active.next(), null);
  await stop;
  const code = docker('inspect', '--format', '{{.State.ExitCode}}', apis[0]!);
  assert.equal(code, '0');
  const elapsedMs = Number((performance.now() - started).toFixed(2));
  const addresses = [
    docker(
      'inspect',
      '--format',
      '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
      apis[1]!,
    ),
  ];
  const remaining = await samplePools(database, addresses);
  docker('start', apis[0]!);
  urls[0] = 'http://' + port(apis[0]!, '3000');
  await until(async () => (await fetch(urls[0]! + '/ready')).ok);
  const recovered = await openTracking(urls[0]!, id, buyer!.token, snapshot.id);
  readers.push(recovered);
  assert.equal(
    (await expectFrame(recovered, 'snapshot')).data.status,
    'PLACED',
  );
  recovered.close();
  report.sigterm = {
    exitCode: Number(code),
    elapsedMs,
    otherApiSessions: remaining,
    apiRestart: 'resumed persisted order',
  };
}

try {
  db = await start(false, batching, batching);
  launchWorker(batching);
  step = 'HTTP workflow';
  await smoke(db);
  await db.destroy();
  db = undefined;
  step = 'database restart';
  await outage();
  db = connectDatabase();
  step = 'sustained measurement';
  await measure(db);
  step = 'API shutdown and restart';
  await shutdown(db);
} catch (err) {
  errors.verification = 1;
  // Avoid dumping errors that may include Docker options or HTTP data.
  report.failure = err instanceof Error ? err.name : 'UnknownError';
  report.failureStep = step;
  if (err instanceof Error) {
    if (
      'code' in err &&
      typeof err.code === 'string' &&
      /^[A-Z_0-9]{1,40}$/.test(err.code)
    )
      report.failureCode = err.code;
    report.failureSite = err.stack
      ?.split('\n')
      .filter((line) => line.trim().startsWith('at '))
      .slice(0, 3);
  }
} finally {
  for (const stream of readers) stream.close();
  await db?.destroy();
  finish(report, errors, true);
}
