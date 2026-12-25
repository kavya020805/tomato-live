import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { seedDemoAccounts } from '../../src/identity/demo-accounts.ts';
import { roles } from '../../src/identity/model.ts';
import { Client, ignoreStopped } from './client.ts';
import { Clock, Stopped } from './clock.ts';
import { reproduction, type SimulatorConfig } from './config.ts';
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
  dispatchWaits,
  judge,
  sessions,
  sqlTotals,
  verify,
  type Reconciliation,
} from './verify.ts';
import { healthy, World, type Actor, type Hooks } from './world.ts';

export interface RunContext {
  run: string;
  config: SimulatorConfig;
  git: Report['run']['git'];
  /** Aborted by a signal handler. The reason becomes the run status. */
  stop: AbortController;
  hooks?: Hooks;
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
) {
  const { clock, metrics } = world;
  const containers = async () => {
    for (;;) {
      for (const { role, cpu, memoryMiB } of await stack.stats()) {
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
      await clock.after(2000);
    }
  };
  await Promise.all([containers(), database()]);
}

/** Evidence that only the servers have: planner, scheduler and limiter logs. */
async function readLogs(stack: Stack) {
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
  return totals;
}

function waitTables(
  rows: Awaited<ReturnType<typeof dispatchWaits>>,
  world: World,
) {
  const values = (
    items: typeof rows,
    key: 'offer_ms' | 'assigned_ms' | 'acceptance_ms',
  ) =>
    distribution(items.flatMap((row) => (row[key] === null ? [] : [row[key]])));
  const cohorts = Map.groupBy(
    rows,
    (row) => world.orders.get(row.id)?.spec.cohort ?? 'unknown',
  );
  return {
    'READY to first offer': values(rows, 'offer_ms'),
    'READY to accepted assignment': values(rows, 'assigned_ms'),
    'Offer to acceptance': values(rows, 'acceptance_ms'),
    ...Object.fromEntries(
      Array.from(cohorts)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, items]) => [
          `READY to first offer, ${name} cohort`,
          values(items, 'offer_ms'),
        ]),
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
      hooks: context.hooks ?? healthy,
    });
    const active = world;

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
    const riders = scenario.riders.map(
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
    const begun = clock.now();
    const background = [
      ...riders.map((rider) => rider.start()),
      watchOperations(active, admin).catch(ignoreStopped),
      watchInfrastructure(active, stack, peaks, sampled).catch(ignoreStopped),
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
      result = await verify(stack.db, expected);
      failures.push(
        ...judge(
          result,
          expected,
          // A timeout promised complete delivery. An interruption did not.
          status === 'completed' || status === 'timed_out',
        ).map((failure) => 'reconciliation: ' + failure),
      );
      waits = waitTables(await dispatchWaits(stack.db), world);
      totals = await sqlTotals(stack.db);
      logs = await readLogs(stack);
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
  for (const kind of ['unexpected', 'rate_limited', 'transient', 'transport'])
    if (outcomesOf(kind)) failures.push(`HTTP ${kind}: ${outcomesOf(kind)}`);
  if (metrics.get('tracking.frames.foreign'))
    failures.push('a stream carried another order');
  if (metrics.get('tracking.lifecycle.missing'))
    failures.push(
      `missing lifecycle events: ${metrics.get('tracking.lifecycle.missing')}`,
    );
  if (unfinishedStreams)
    failures.push(`streams without a terminal event: ${unfinishedStreams}`);
  if (metrics.sum('tracking.disconnects.'))
    failures.push(
      `unexpected stream disconnects: ${metrics.sum('tracking.disconnects.')}`,
    );

  const orders = metrics.counters('orders.');
  const completed = expected.delivered + expected.cancelled;
  const elapsed = clock.now();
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
      timeline: { events: timeline.size, dropped: timeline.dropped },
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
  );
  if (redactions)
    failures.push(`redacted secrets in the report: ${redactions}`);
  return { directory, failures, report, status };
}
