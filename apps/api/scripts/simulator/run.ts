import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { seedDemoAccounts } from '../../src/identity/demo-accounts.ts';
import { roles } from '../../src/identity/model.ts';
import { Client, ignoreStopped } from './client.ts';
import { Clock, Stopped } from './clock.ts';
import { reproduction, type SimulatorConfig } from './config.ts';
import { matchSlow, watchProcess, type ServerResponse } from './diagnostics.ts';
import { Faults, type Check } from './faults.ts';
import {
  databaseOffset,
  history,
  pickupWaits,
  stageWaits,
  stateAt,
  type History,
} from './lifecycle.ts';
import { distribution, Metrics } from './metrics.ts';
import { admit, processOrder } from './orders.ts';
import {
  limitations,
  schemaVersion,
  Timeline,
  writeReport,
  type Report,
  type Status,
} from './report.ts';
import { Rider } from './rider.ts';
import { assertDisposable } from './safety.ts';
import { createScenario, type Scenario } from './scenario.ts';
import { cleanup, Stack } from './stack.ts';
import { startSupport } from './support.ts';
import { Tracker } from './tracking.ts';
import {
  judge,
  liveViolations,
  sessions,
  sqlTotals,
  verify,
  type Reconciliation,
} from './verify.ts';
import { healthy, World, type Actor } from './world.ts';

export interface RunContext {
  run: string;
  config: SimulatorConfig;
  git: Report['run']['git'];
  /** Aborted by a signal handler. The reason becomes the run status. */
  stop: AbortController;
  log: (message: string) => void;
}

type Provisioned = Record<'riders' | 'restaurants' | 'customers', Actor[]>;

/** The official evaluator call, with a check that every actor came back. */
async function provision(client: Client, scenario: Scenario, capacity: number) {
  const wanted = {
    riders: scenario.riders.length,
    restaurants: scenario.restaurants.length,
    customers: scenario.customers.length,
  };
  const { body } = await client.post<Provisioned>(
    'provision',
    '/api/eval/actors',
    { json: { ...wanted, near: scenario.centre, rider_capacity: capacity } },
  );
  const actors = [...body.riders, ...body.restaurants, ...body.customers];
  for (const key of ['riders', 'restaurants', 'customers'] as const)
    if (body[key]?.length !== wanted[key])
      throw new Error(`Incomplete provisioning of ${key}`);
  if (
    actors.some((actor) => !actor.id || !actor.token) ||
    new Set(actors.map((actor) => actor.id)).size !== actors.length
  )
    throw new Error('Provisioning returned an invalid actor');
  return body;
}

/** A synthetic administrator, signed in through the normal login route. */
async function signInAdmin(stack: Stack, client: Client): Promise<Actor> {
  const passwords = Object.fromEntries(
    roles.map((role) => [
      `DEMO_${role}_PASSWORD`,
      randomBytes(24).toString('hex'),
    ]),
  );
  await assertDisposable(stack.db, stack.run);
  await seedDemoAccounts(stack.db, passwords);
  const { body } = await client.post<{
    actor: { id: string };
    access_token: string;
  }>('login', '/api/auth/login', {
    json: { login: 'demo-admin', password: passwords.DEMO_ADMIN_PASSWORD },
  });
  return { id: body.actor.id, token: body.access_token };
}

// Provisioning scatters kitchens at random and has no coordinate input. This
// is the only direct write, and it happens before the first order exists.
async function placeRestaurants(
  stack: Stack,
  scenario: Scenario,
  restaurants: Actor[],
) {
  await assertDisposable(stack.db, stack.run);
  const points = scenario.restaurants.map(({ pickup }) => pickup);
  await sql`UPDATE restaurant_profiles r
    SET pickup_location=ST_Point(p.lng,p.lat,4326)::geography
    FROM unnest(${restaurants.map((r) => r.id)}::uuid[],${points.map((p) => p.lat)}::float8[],${points.map((p) => p.lng)}::float8[]) AS p(id,lat,lng)
    WHERE r.actor_id=p.id`.execute(stack.db);
}

interface Surge {
  total_waiting_orders: number;
  unique_available_slots: number;
  online_riders: number;
  zones: { level: string; waiting_orders: number; no_supply: boolean }[];
}

async function watchOperations(world: World, admin: Actor) {
  const { client, clock, config, metrics, timeline } = world;
  for (;;) {
    const [surge, delays] = await Promise.all([
      client.get<Surge>('admin.surge', '/api/admin/surge?limit=50', {
        token: admin.token,
      }),
      client.get<{ items: { code: string; is_delayed: boolean | null }[] }>(
        'admin.delays',
        '/api/admin/delays?limit=50&scope=active',
        { token: admin.token },
      ),
    ]);
    const { body } = surge;
    metrics.count('admin.snapshots');
    metrics.observe('admin.waiting', body.total_waiting_orders);
    metrics.observe('admin.free_slots', body.unique_available_slots);
    const levels: Record<string, number> = {};
    for (const zone of body.zones)
      levels[zone.level] = (levels[zone.level] ?? 0) + 1;
    for (const level of Object.keys(levels))
      metrics.count('admin.levels.' + level, levels[level]);
    timeline.add(surge.finishedAt, 'surge_snapshot', 'api', {
      detail: {
        waiting: body.total_waiting_orders,
        free_slots: body.unique_available_slots,
        online_riders: body.online_riders,
        levels,
        // First page only. It is an operational sample, not a census.
        delayed_in_page: delays.body.items.filter((item) => item.is_delayed)
          .length,
      },
    });
    await clock.after(config.adminSeconds * 1000);
  }
}

type Peaks = Record<string, { memory_mib: number; cpu_percent: number }>;
async function watchInfrastructure(
  world: World,
  stack: Stack,
  peaks: Peaks,
  sampled: {
    sessions: number;
    active: number;
    lock_waits: number;
    samples: number;
  },
  everySample: () => void,
) {
  const { clock, metrics } = world;
  const containers = async () => {
    for (;;) {
      // Docker cannot report a container that is restarting.
      const stats = await stack.stats().catch(() => {
        metrics.count('infrastructure.missed');
        return [];
      });
      for (const { role, cpu, memoryMiB } of stats) {
        const peak = (peaks[role] ??= { memory_mib: 0, cpu_percent: 0 });
        peak.memory_mib = Math.max(
          peak.memory_mib,
          Number(memoryMiB.toFixed(1)),
        );
        peak.cpu_percent = Math.max(peak.cpu_percent, cpu);
      }
      metrics.count('infrastructure.samples');
      await clock.after(10_000);
    }
  };
  const database = async () => {
    for (;;) {
      const now = await sessions(stack.db);
      sampled.samples++;
      sampled.sessions = Math.max(sampled.sessions, now.total);
      sampled.active = Math.max(sampled.active, now.active);
      sampled.lock_waits = Math.max(sampled.lock_waits, now.lock_waits);
      world.tracker?.sweep();
      everySample();
      await clock.after(2000);
    }
  };
  await Promise.all([containers(), database()]);
}

/** Evidence that only the servers have: planner, scheduler and limiter logs. */
async function readLogs(stack: Stack, runTime: (at: number) => number) {
  // Includes tracking streams, which end late by design. matchSlow ignores
  // whatever does not belong to a slow client request.
  const responses: ServerResponse[] = [];
  const totals = {
    errors: 0,
    surge_changed: 0,
    boosted: 0,
    unavailable_searches: 0,
    limiter: { allowed: 0, rejected: 0, unavailable: 0 },
  };
  for (const name of [...stack.apis, stack.names.worker])
    await stack.logs(name, (entry) => {
      if (Number(entry.level) >= 50) totals.errors++;
      const ms = Number(entry.responseTime);
      if (ms >= 100 && responses.length < 10_000)
        responses.push({
          api: stack.apis.indexOf(name) + 1,
          ended_ms: Math.round(runTime(Number(entry.time))),
          ms: Math.round(ms),
        });
      const surge = entry.surge as
        { changed?: boolean; boost?: number; outcome?: string } | undefined;
      if (surge?.outcome === 'offered' && Number(surge.boost) > 0) {
        totals.boosted++;
        if (surge.changed) totals.surge_changed++;
      }
      if (surge?.outcome === 'unavailable') totals.unavailable_searches++;
      const { policies } = (entry.rateLimit ?? {}) as {
        policies?: Record<
          string,
          { allowed: number; rejected: number; unavailable: number }
        >;
      };
      for (const policy of Object.values(policies ?? {})) {
        totals.limiter.allowed += policy.allowed;
        totals.limiter.rejected += policy.rejected;
        totals.limiter.unavailable += policy.unavailable;
      }
    });
  return { ...totals, responses };
}

/** Stage durations for the whole run, plus the first offer per fixed cohort. */
function waitTables(past: History, world: World) {
  const { riders, capacity } = world.config;
  const cohorts = Map.groupBy(
    past.orders,
    (row) => world.orders.get(row.id)?.spec.cohort ?? 'unknown',
  );
  return {
    ...stageWaits(past, riders * capacity),
    ...Object.fromEntries(
      Array.from(cohorts)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, items]) => [
          `READY to first offer, ${name} cohort`,
          distribution(
            items.flatMap((row) =>
              row.ready === null || row.offered === null
                ? []
                : [row.offered - row.ready],
            ),
          ),
        ]),
    ),
  };
}

/** One line per scheduled order. Times are seconds after the first arrival. */
function orderRows(past: History, world: World, databaseBegun: number) {
  const stored = new Map(past.orders.map((row) => [row.id, row]));
  const sent = new Map(
    [...world.orders.values()].map((record) => [record.spec.alias, record]),
  );
  const seconds = (at: number | null | undefined, origin: number) =>
    at === null || at === undefined
      ? null
      : Number(((at - origin) / 1000).toFixed(3));
  return world.scenario.orders.map((spec) => {
    const record = sent.get(spec.alias);
    const row = record && stored.get(record.id);
    const db = (at: number | null | undefined) => seconds(at, databaseBegun);
    return {
      order: spec.alias,
      scheduled: spec.arrivalMs / 1000,
      submitted: seconds(record?.submittedAt, world.begunAt),
      created: db(row?.created),
      paid: db(row?.paid),
      ready: db(row?.ready),
      first_offer: db(row?.offered),
      assigned: db(row?.assigned),
      picked_up: db(row?.pickedUp),
      delivered: db(row?.delivered),
      cancelled: db(row?.cancelled),
      offers: row?.offers ?? 0,
    };
  });
}

/** What each rider demonstrably did. An idle rider is never called moving. */
function fleetActivity(riders: Rider[]) {
  const count = (test: (rider: Rider) => boolean) => riders.filter(test).length;
  return {
    riders: riders.length,
    reported_gps: count((r) => r.activity.reports > 0),
    moved: count((r) => r.activity.moved > 0),
    /** Straight lines between confirmed reports, for the rider that moved least. */
    least_moved_meters: Math.round(
      Math.min(...riders.map((r) => r.activity.meters)),
    ),
    assigned_work: count((r) => r.assignments > 0),
    idle_without_work: count((r) => !r.assignments && !r.activity.moved),
    patrolled_without_work: count(
      (r) => !r.assignments && r.activity.moved > 0,
    ),
    assigned_but_never_moved: count(
      (r) => r.assignments > 0 && !r.activity.moved,
    ),
    gps_reports: riders.reduce((sum, r) => sum + r.activity.reports, 0),
    gps_reports_with_movement: riders.reduce(
      (sum, r) => sum + r.activity.moved,
      0,
    ),
  };
}

export async function simulate(context: RunContext) {
  const { config, git, log, run, stop } = context;
  const { features } = config;
  const scenario = createScenario(config);
  const clock = new Clock(stop.signal);
  const metrics = new Metrics();
  const timeline = new Timeline();
  const stack = new Stack(run, config);
  const secrets: string[] = Object.values(stack.secrets);
  const failures: string[] = [];
  const peaks: Peaks = {};
  const sampled = { sessions: 0, active: 0, lock_waits: 0, samples: 0 };
  const startedAt = new Date();
  let status: Status = 'completed';
  let world: World | undefined;
  let tracker: Tracker | undefined;
  let support: Awaited<ReturnType<typeof startSupport>> | undefined;
  let result: Reconciliation | undefined;
  let logs: Awaited<ReturnType<typeof readLogs>> | undefined;
  let waits: ReturnType<typeof waitTables> | undefined;
  let totals: Awaited<ReturnType<typeof sqlTotals>> | undefined;
  let past: History | undefined;
  let riders: Rider[] = [];
  let checks: Check[] | undefined;
  let processWatch: ReturnType<typeof watchProcess> | undefined;
  let processResult:
    ReturnType<NonNullable<typeof processWatch>['stop']> | undefined;
  /** Epoch milliseconds of the first arrival on the PostgreSQL clock. */
  let databaseBegun = 0;
  let live: Record<string, unknown> | undefined;
  const faults = config.faults ? new Faults() : undefined;
  const wallAtZero = Date.now() - clock.now();
  let infrastructure: Record<string, unknown> = {};
  let workloadMs: number | undefined;
  let unfinishedStreams = 0;
  let deadline: NodeJS.Timeout | undefined;

  const failed = (error: unknown, during: string) => {
    // Messages from this tool are written to be safe. Others can carry
    // connection details, so only their type is reported.
    const own = error instanceof Error && error.constructor !== Error;
    const message = error instanceof Error ? error.message : 'unknown error';
    const safe = /password|postgres|token/i.test(message)
      ? ''
      : message.slice(0, 200);
    failures.push(
      `${during}: ${own ? error.constructor.name + ' ' : ''}${safe}`.trim(),
    );
  };

  try {
    log('Starting disposable containers');
    await stack.start();
    clock.check();
    infrastructure = await stack.describe();
    const client = new Client(stack.urls, metrics, clock, config.concurrency);
    tracker = config.tracking ? new Tracker(client, clock, metrics) : undefined;
    world = new World({
      config,
      scenario,
      clock,
      client,
      metrics,
      timeline,
      tracker,
      hooks: faults ?? healthy,
    });
    const active = world;
    if (tracker) {
      // Estimates change constantly. A replay needs one per order every
      // fifteen seconds, and every change of stage.
      const shown = new Map<string, { at: number; stage: unknown }>();
      tracker.onEta = (id, eta, at) => {
        const last = shown.get(id);
        if (last && last.stage === eta.stage && at - last.at < 15_000) return;
        shown.set(id, { at, stage: eta.stage });
        const { stage, method, remaining_seconds } = eta;
        timeline.add(at, 'eta_observed', 'api', {
          order: active.orders.get(id)!.spec.alias,
          detail: {
            stage,
            method,
            remaining_seconds,
            lower_seconds: eta.lower_seconds,
            upper_seconds: eta.upper_seconds,
            shared: eta.shared_delivery === true,
          },
        });
      };
    }
    processWatch = watchProcess(clock, client, metrics);

    log('Provisioning actors through the evaluator endpoint');
    const cast = await provision(client, scenario, config.capacity);
    const admin = await signInAdmin(stack, client);
    await placeRestaurants(stack, scenario, cast.restaurants);
    if (config.support) support = await startSupport(active, stack);
    for (const [role, list] of [
      ['restaurant', scenario.restaurants],
      ['rider', scenario.riders],
      ['customer', scenario.customers],
    ] as const)
      for (const actor of list)
        timeline.add(clock.now(), 'actor_created', 'api', {
          role,
          [role]: actor.alias,
          ...('pickup' in actor
            ? { point: actor.pickup, zone: actor.zone }
            : 'home' in actor
              ? { point: actor.home }
              : {}),
        });
    riders = scenario.riders.map(
      (rider, index) =>
        new Rider(active, { ...cast.riders[index]!, ...rider, index }),
    );
    // Every rider is online before demand begins.
    await Promise.all(riders.map((rider) => rider.publish()));
    active.onAdvance = (record, stage) => support?.consult(record, stage);

    log(
      `Running ${config.orders} orders for up to ${config.maxRuntimeSeconds} seconds`,
    );
    deadline = setTimeout(
      () => stop.abort('timed_out'),
      config.maxRuntimeSeconds * 1000,
    );
    const broken = Promise.withResolvers<never>();
    broken.promise.catch(() => {});
    const offset = await databaseOffset(stack.db, () => clock.now());
    const begun = clock.now();
    active.begunAt = begun;
    databaseBegun = begun + offset;
    // The client counters at the checkpoint. Order states come from stored
    // history, which can be read for the exact instant afterwards.
    const checkpoint = async () => {
      if (!config.checkpointSeconds) return;
      await clock.until(begun + config.checkpointSeconds * 1000);
      const errors = Object.fromEntries(
        ['unexpected', 'rate_limited', 'transient', 'transport'].map((kind) => [
          kind,
          Object.entries(metrics.counters('http.')).reduce(
            (sum, [name, n]) => sum + (name.endsWith('.' + kind) ? n : 0),
            0,
          ),
        ]),
      );
      live = {
        attempted: metrics.get('orders.attempted'),
        confirmed_by_responses: metrics.get('orders.created'),
        http_errors: errors,
      };
      const violations = await liveViolations(stack.db, config.capacity);
      live.violations = violations;
      failures.push(...violations.map((name) => 'at the checkpoint: ' + name));
    };
    const background = [
      checkpoint().catch(ignoreStopped),
      ...(faults ? [faults.run(active, stack, riders, begun)] : []),
      ...riders.map((rider) => rider.start()),
      watchOperations(active, admin).catch(ignoreStopped),
      watchInfrastructure(active, stack, peaks, sampled, () =>
        processWatch?.sample(),
      ).catch(ignoreStopped),
      admit(active, begun, (spec) =>
        processOrder(
          active,
          {
            run,
            customers: cast.customers,
            restaurants: cast.restaurants,
            admin,
            webhookSecret: stack.secrets.PAYMENT_WEBHOOK_SECRET,
          },
          spec,
        ).catch((error: unknown) => {
          // Stop at the first real failure instead of waiting for a timeout.
          if (!(error instanceof Stopped)) broken.reject(error);
        }),
      ).catch(ignoreStopped),
    ];
    for (const task of background) task.catch(broken.reject);
    const heartbeat = (async () => {
      for (;;) {
        await clock.after(15_000);
        log(
          `${Math.round((clock.now() - begun) / 1000)} s: ${metrics.get('orders.created')} created, ${metrics.get('orders.assigned')} assigned, ${metrics.get('orders.delivered')} delivered, ${metrics.get('orders.cancelled')} cancelled`,
        );
      }
    })().catch(ignoreStopped);
    try {
      await Promise.race([
        active.finished.promise,
        broken.promise,
        clock.stopped.then(() => {
          throw new Stopped();
        }),
      ]);
      workloadMs = clock.now() - begun;
      await support?.probe();
      // Every order is terminal. Allow the last frames to arrive.
      unfinishedStreams = (await tracker?.finish(15_000)) ?? 0;
    } finally {
      clearTimeout(deadline);
      if (!stop.signal.aborted) stop.abort('completed');
      await Promise.allSettled([...background, heartbeat]);
    }
  } catch (error) {
    if (!(error instanceof Stopped)) {
      status = 'failed';
      failed(error, 'run');
    }
  } finally {
    clearTimeout(deadline);
    if (!stop.signal.aborted) stop.abort('completed');
    const reason: unknown = stop.signal.reason;
    if (
      status !== 'failed' &&
      (reason === 'interrupted' || reason === 'timed_out')
    )
      status = reason;
    timeline.add(clock.now(), 'run_stopping', 'simulator', {
      detail: { status },
    });
    processResult = processWatch?.stop();
    await tracker?.finish(0);
    await support?.close().catch((error) => failed(error, 'support shutdown'));
  }

  // Reconciliation reads the database on its own connection, after all actors
  // have stopped. It does not trust anything the actors reported.
  const outcomes = world?.outcomes() ?? new Map();
  const values = [...outcomes.values()];
  const expected = {
    created: config.orders,
    delivered: values.filter((v) => v === 'DELIVERED').length,
    cancelled: values.filter((v) => v === 'CANCELLED').length,
    capacity: config.capacity,
    batching: features.batching,
    outcomes,
  };
  if (world) {
    log('Reconciling PostgreSQL history');
    try {
      // Give both processes one interval to flush their last log summaries.
      if (features.rateLimits)
        await new Promise((resolve) => setTimeout(resolve, 5500));
      totals = await sqlTotals(stack.db);
      result = await verify(stack.db, expected);
      failures.push(
        ...judge(
          result,
          expected,
          // A timeout promised complete delivery. An interruption did not.
          status === 'completed' || status === 'timed_out',
        ).map((failure) => 'reconciliation: ' + failure),
      );
      past = await history(stack.db);
      waits = waitTables(past, world);
      if (faults) {
        checks = await faults.verify(world, stack.db);
        for (const { name, passed } of checks)
          if (!passed) failures.push('fault scenario: ' + name);
      }
      logs = await readLogs(stack, (at) => at - wallAtZero);
      if (logs.errors) failures.push(`server log errors: ${logs.errors}`);
    } catch (error) {
      failed(error, 'reconciliation');
    }
  }
  if (support)
    failures.push(...new Set(support.failures.map((f) => 'support: ' + f)));
  const http = metrics.counters('http.');
  const outcomesOf = (kind: string) =>
    Object.entries(http).reduce(
      (total, [name, count]) => total + (name.endsWith('.' + kind) ? count : 0),
      0,
    );
  // Only errors observed around a deliberate restart are accepted.
  const { tolerated } = faults ?? {
    tolerated: { transient: 0, transport: 0, disconnects: 0 },
  };
  for (const kind of [
    'unexpected',
    'rate_limited',
    'transient',
    'transport',
  ] as const) {
    const allowed =
      kind === 'transient' || kind === 'transport' ? tolerated[kind] : 0;
    if (outcomesOf(kind) > allowed)
      failures.push(`HTTP ${kind}: ${outcomesOf(kind) - allowed}`);
  }
  if (metrics.get('tracking.frames.foreign'))
    failures.push('a stream carried another order');
  if (metrics.get('tracking.lifecycle.missing'))
    failures.push(
      `missing lifecycle events: ${metrics.get('tracking.lifecycle.missing')}`,
    );
  if (unfinishedStreams)
    failures.push(`streams without a terminal event: ${unfinishedStreams}`);
  const disconnects =
    metrics.sum('tracking.disconnects.') - tolerated.disconnects;
  if (disconnects > 0)
    failures.push(`unexpected stream disconnects: ${disconnects}`);
  const fleet = fleetActivity(riders);
  if (status === 'completed' && fleet.reported_gps !== config.riders)
    failures.push(`riders without GPS: ${config.riders - fleet.reported_gps}`);
  if (
    status === 'completed' &&
    config.patrolMeters &&
    fleet.moved !== config.riders
  )
    failures.push(`riders that never moved: ${config.riders - fleet.moved}`);
  if (fleet.assigned_but_never_moved)
    failures.push(
      `assigned riders that never moved: ${fleet.assigned_but_never_moved}`,
    );

  const orders = metrics.counters('orders.');
  const completed = expected.delivered + expected.cancelled;
  const elapsed = clock.now();
  const rows = past && world ? orderRows(past, world, databaseBegun) : [];
  const last = (key: 'submitted' | 'assigned' | 'delivered') =>
    rows.reduce((max, row) => Math.max(max, row[key] ?? 0), 0);
  const at = config.checkpointSeconds;
  const aliases = new Map(
    [...(world?.orders ?? [])].map(([id, { spec }]) => [id, spec.alias]),
  );
  const report: Report = {
    run: {
      schema_version: schemaVersion,
      run_id: run,
      status,
      passed: status === 'completed' && !failures.length,
      failures,
      incomplete_orders: config.orders - completed,
      git,
      started_at: startedAt.toISOString(),
      finished_at: new Date().toISOString(),
      wall_seconds: Number((elapsed / 1000).toFixed(1)),
      seed: config.seed,
      features,
      config: Object.fromEntries(
        Object.entries(config).filter(([key]) => key !== 'output'),
      ) as Omit<SimulatorConfig, 'output'>,
      scenario: {
        centre: scenario.centre,
        zones: scenario.zones,
        cohorts: Object.fromEntries(
          Array.from(
            Map.groupBy(scenario.orders, (order) => order.cohort),
            ([name, list]) => [name, list.length],
          ),
        ),
      },
      infrastructure,
      timeline: {
        events: timeline.size,
        dropped: timeline.dropped,
        movement_stride: timeline.stride.rider_moved,
        last_movement_ms: timeline.lastMovement,
      },
      limitations,
      reproduce: [`docker build -t ${config.image} .`, reproduction(config)],
    },
    metrics: {
      definitions: {
        latency:
          'Milliseconds on the client monotonic clock, from the start of one attempt to its parsed response. Queueing for a concurrency slot is excluded.',
        percentiles:
          'Nearest rank. Above 10,000 observations a uniform reservoir is used and its size is given as sampled.',
        dispatch:
          'Milliseconds between PostgreSQL timestamps of the same database.',
        checkpoint:
          'Order states come from stored history as of that instant. Seconds count from the first scheduled arrival.',
        intentional: 'Deliberate duplicates and probes. Excluded from errors.',
        distance:
          'Straight-line metres driven by the synthetic movement model. Not road distance.',
      },
      workload_seconds:
        workloadMs === undefined
          ? null
          : Number((workloadMs / 1000).toFixed(1)),
      orders: {
        ...orders,
        remaining: config.orders - completed,
        replays: metrics.counters('replays.'),
        offers: metrics.counters('offers.'),
        assignments_withdrawn: metrics.get('assignments.withdrawn'),
        cancellations_too_late: metrics.get('cancellations.too_late'),
      },
      demand: {
        arrival_window_seconds: config.arrivalSeconds,
        last_submission_seconds: last('submitted'),
        last_assignment_seconds: last('assigned'),
        last_delivery_seconds: last('delivered'),
        drain_after_last_submission_seconds: Number(
          Math.max(0, last('delivered') - last('submitted')).toFixed(1),
        ),
        scheduling_lag_ms: metrics.distribution('demand.lag'),
      },
      checkpoint:
        past && at
          ? {
              at_seconds: at,
              scheduled: rows.filter((row) => row.scheduled <= at).length,
              submitted: rows.filter(
                (row) => row.submitted !== null && row.submitted <= at,
              ).length,
              ...stateAt(past, databaseBegun + at * 1000),
              total_slots: config.riders * config.capacity,
              // Absent when every order finished before this moment.
              live: live ?? null,
            }
          : null,
      fleet,
      ...(faults
        ? { faults: { checks: checks ?? [], tolerated: faults.tolerated } }
        : {}),
      longest_pickup_waits: pickupWaits(past?.orders ?? [])
        .slice(0, 5)
        .map(({ id, wait_ms, overtaken }) => ({
          order: aliases.get(id),
          seconds: Number((wait_ms / 1000).toFixed(1)),
          newer_orders_collected_first: overtaken,
        })),
      fairness: {
        overdue_seconds: config.overdueSeconds,
        independent_choices: metrics.get('stops.independent'),
        changed_by_age: metrics.get('stops.protected'),
        orders_overtaken: pickupWaits(past?.orders ?? []).filter(
          ({ overtaken }) => overtaken,
        ).length,
      },
      diagnostics: {
        ...(processResult ?? {}),
        client_queue_ms: metrics.distribution('client.queue'),
        connect_ms: metrics.distribution('client.connect'),
        slow_requests: matchSlow(
          world?.client.slow ?? [],
          logs?.responses ?? [],
        ),
      },
      dispatch: {
        waits_ms: waits ?? {},
        expired_offers: result?.counts.expired ?? null,
        unavailable_searches: logs?.unavailable_searches ?? null,
      },
      http: {
        requests: metrics.sum('http.'),
        peak_concurrency: world?.client.peak ?? 0,
        outcomes: http,
        latency_ms: metrics.distributions('http.'),
      },
      tracking: {
        counts: metrics.counters('tracking.'),
        latency_ms: metrics.distributions('tracking.'),
      },
      features: {
        batches: {
          confirmed: result?.facts.confirmedBatches ?? null,
          completed_shared: result?.facts.completedSharedDeliveries ?? null,
          planned_saving_meters: result?.facts.plannedSavingMeters ?? null,
          routes_seen_by_riders: metrics.get('routes.confirmed'),
        },
        simulated_meters: Object.fromEntries(
          Object.entries(metrics.counters('meters.')).map(([name, value]) => [
            name,
            Math.round(value),
          ]),
        ),
        surge: {
          boosted_offers: logs?.boosted ?? null,
          reordered_offers: logs?.surge_changed ?? null,
          snapshots: metrics.get('admin.snapshots'),
          zone_levels: metrics.counters('admin.levels.'),
          waiting: metrics.distribution('admin.waiting'),
        },
        rate_limits: {
          ...(logs?.limiter ?? {}),
          intentional_rejections: metrics.get('support.limited'),
          unexpected_rejections: outcomesOf('rate_limited'),
        },
        support: support
          ? { ...metrics.counters('support.'), samples: support.samples }
          : null,
      },
      infrastructure: {
        peaks,
        peak_sessions: sampled,
        sql: totals ?? null,
        simulator_rss_mib: Math.round(process.memoryUsage().rss / 1024 / 1024),
      },
    },
    reconciliation: result ?? { unavailable: true },
  };

  // Close connections before removing the server they point at.
  await stack.close();
  if (config.keep)
    log(`Containers kept. Remove them with: pnpm simulator --cleanup ${run}`);
  else
    try {
      await cleanup(run);
    } catch (error) {
      failed(error, 'cleanup');
      report.run.passed = false;
    }
  const { directory, redactions } = writeReport(
    config.output,
    report,
    timeline,
    secrets,
    rows,
  );
  if (redactions)
    failures.push(`redacted secrets in the report: ${redactions}`);
  return { directory, failures, report, status };
}
