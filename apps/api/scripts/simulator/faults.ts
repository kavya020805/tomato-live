import { sql } from 'kysely';
import { ignoreStopped } from './client.ts';
import type { Rider } from './rider.ts';
import type { Db, Stack } from './stack.ts';
import type { Hooks, World } from './world.ts';

/** Real deadlines of the application. The scenario waits for them. */
const offerSeconds = 30;
const freshSeconds = 60;
const refusals = 3;
/** Dispatch lets a rider return this long after a missed deadline. */
const cooldownSeconds = 30;

export interface Check {
  name: string;
  passed: boolean;
  evidence: Record<string, unknown>;
}
interface Tolerated {
  transient: number;
  transport: number;
  disconnects: number;
}

/** One offer for an order, in creation order. */
export interface OfferRow {
  rider: string;
  state: string;
  /** Seconds between the offer and the release of its slot. */
  held: number | null;
  /** Seconds between the first offer's deadline and this offer. */
  since_deadline: number;
  accepted: boolean;
  /** Riders not yet tried that could have taken this offer. */
  untried_eligible: number;
}

/**
 * An untried eligible rider always comes first. A rider that missed the
 * deadline may return after the cooldown when nobody else can take the order.
 */
export function judgeReoffer(offers: OfferRow[], delivered: boolean) {
  const [first, next] = offers;
  const expired =
    first?.state === 'EXPIRED' && (first.held ?? 0) >= offerSeconds;
  const reached =
    next === undefined
      ? 'nobody'
      : next.rider !== first?.rider
        ? 'another rider'
        : next.since_deadline >= cooldownSeconds && next.untried_eligible === 0
          ? 'same rider, the only one eligible'
          : 'same rider too early';
  return {
    reached,
    passed:
      expired &&
      delivered &&
      offers.filter((offer) => offer.accepted).length === 1 &&
      reached !== 'nobody' &&
      reached !== 'same rider too early',
  };
}

const requestFailures = (world: World, kind: string) =>
  Object.entries(world.metrics.counters('http.')).reduce(
    (sum, [name, count]) => sum + (name.endsWith('.' + kind) ? count : 0),
    0,
  );
const snapshot = (world: World): Tolerated => ({
  transient: requestFailures(world, 'transient'),
  transport: requestFailures(world, 'transport'),
  disconnects: world.metrics.sum('tracking.disconnects.'),
});

/**
 * Four deliberate faults in one run: riders who ignore offers, a phone that
 * stops reporting its position, a worker outage and an API restart. Each has
 * its own database evidence, so combining them saves time without mixing
 * results. Only this run's disposable containers are touched.
 */
export class Faults implements Hooks {
  /** Transport errors seen around the API restart. Others still fail a run. */
  readonly tolerated: Tolerated = {
    transient: 0,
    transport: 0,
    disconnects: 0,
  };
  private readonly refused = new Map<string, string>();
  private silentRider: string | undefined;
  private outage:
    { stoppedAt: Date; startedAt: Date; queued: string[] } | undefined;
  private silence:
    | {
        rider: Rider;
        held: number;
        lastReceivedAt: string;
        resumedAt?: string;
        idleSeconds: number;
      }
    | undefined;
  private restart:
    | { streams: number; at: Date; delivered: number; seconds: number }
    | undefined;

  reportsGps(rider: string) {
    return rider !== this.silentRider;
  }
  acceptsOffer(rider: string, order: string) {
    if (
      this.refused.size >= refusals ||
      this.refused.has(order) ||
      rider === this.silentRider
    )
      return true;
    this.refused.set(order, rider);
    return false;
  }

  /** Runs beside the workload. Ends early if every order finishes first. */
  async run(world: World, stack: Stack, riders: Rider[], begun: number) {
    try {
      await this.stopWorker(world, stack, begun);
      await Promise.all([
        world.clock
          .until(begun + 40_000)
          .then(() => this.silencePhone(world, riders)),
        world.clock
          .until(begun + 60_000)
          .then(() => this.restartApi(world, stack)),
      ]);
    } catch (error) {
      ignoreStopped(error);
    }
  }

  private note(world: World, detail: Record<string, unknown>) {
    world.timeline.add(world.clock.now(), 'fault_injected', 'simulator', {
      detail,
    });
  }

  private async stopWorker(world: World, stack: Stack, begun: number) {
    const { clock } = world;
    await clock.until(begun + 8_000);
    await stack.stopWorker();
    const stoppedAt = await databaseTime(stack.db);
    this.note(world, { fault: 'worker_stopped' });
    let queued: string[] = [];
    // Wait for real queued work rather than for a fixed time.
    while (queued.length < 5) {
      await clock.after(500);
      queued = await waitingOrders(stack.db);
    }
    await clock.after(3_000);
    queued = await waitingOrders(stack.db);
    this.outage = {
      stoppedAt,
      startedAt: await databaseTime(stack.db),
      queued,
    };
    await stack.startWorker();
    this.note(world, { fault: 'worker_started', queued: queued.length });
  }

  private async silencePhone(world: World, riders: Rider[]) {
    const { clock, config } = world;
    let rider: Rider | undefined;
    // The subject already holds work, so its commitment is tested as well.
    while (!(rider = riders.find((r) => r.load === config.capacity)))
      await clock.after(500);
    this.silentRider = rider.actor.alias;
    // A report that already left the phone still counts.
    await clock.after(1_000);
    const { lastReceivedAt } = rider.activity;
    const silence = (this.silence = {
      rider,
      held: rider.load,
      lastReceivedAt,
      idleSeconds: 0,
    } as NonNullable<Faults['silence']>);
    this.note(world, { fault: 'gps_silent', rider: rider.actor.alias });
    await clock.after(freshSeconds * 1000);
    // Stay silent while a slot is free, so exclusion is actually observable.
    while (silence.idleSeconds < 20) {
      await clock.after(1_000);
      if (rider.load < config.capacity) silence.idleSeconds++;
    }
    this.silentRider = undefined;
    while (rider.activity.lastReceivedAt === lastReceivedAt)
      await clock.after(250);
    silence.resumedAt = rider.activity.lastReceivedAt;
    this.note(world, { fault: 'gps_restored', rider: rider.actor.alias });
  }

  private async restartApi(world: World, stack: Stack) {
    const { clock, metrics, tracker } = world;
    while ((tracker?.active ?? 0) < 5) await clock.after(500);
    const before = snapshot(world);
    const startedAt = clock.now();
    const restart = {
      streams: tracker?.active ?? 0,
      delivered: metrics.get('orders.delivered'),
      at: await databaseTime(stack.db),
      seconds: 0,
    };
    this.note(world, { fault: 'api_restarted', api: 1 });
    await stack.restart({ api: 0 });
    restart.seconds = Number(((clock.now() - startedAt) / 1000).toFixed(1));
    this.restart = restart;
    // Requests and streams that broke during the restart settle within this.
    await clock.after(12_000);
    const after = snapshot(world);
    for (const kind of ['transient', 'transport', 'disconnects'] as const)
      this.tolerated[kind] = after[kind] - before[kind];
  }

  /** Judges each fault from PostgreSQL after all actors have stopped. */
  async verify(world: World, db: Db): Promise<Check[]> {
    const { metrics, orders } = world;
    const ids = new Map([...orders].map(([id, r]) => [r.spec.alias, id]));
    const checks: Check[] = [];

    const expiry = [];
    for (const [alias] of this.refused) {
      // The only rider without fresh GPS is the one this scenario silences.
      const { rows } = await sql<OfferRow & { status: string }>`
        SELECT d.rider_id AS rider,d.state,o.status,d.accepted_at IS NOT NULL AS accepted,
          extract(epoch FROM d.resolved_at-d.created_at)::float8 AS held,
          extract(epoch FROM d.created_at-min(d.expires_at) OVER ())::float8 AS since_deadline,
          (SELECT count(*)::int FROM rider_profiles p
            WHERE NOT EXISTS(SELECT 1 FROM dispatch_offers t
                WHERE t.order_id=d.order_id AND t.rider_id=p.actor_id AND t.created_at<=d.created_at)
              AND NOT coalesce(p.actor_id=${this.silence?.rider.actor.id ?? null}::uuid
                AND d.created_at>=${this.silence?.lastReceivedAt ?? null}::timestamptz+interval '60 seconds'
                AND d.created_at<${this.silence?.resumedAt ?? null}::timestamptz,false)
              AND (SELECT count(*) FROM dispatch_offers s WHERE s.rider_id=p.actor_id
                AND s.created_at<d.created_at
                AND (s.resolved_at IS NULL OR s.resolved_at>d.created_at))<p.capacity
          ) AS untried_eligible
        FROM dispatch_offers d JOIN orders o ON o.id=d.order_id
        WHERE d.order_id=${ids.get(alias)} ORDER BY d.created_at`.execute(db);
      expiry.push({
        order: alias,
        held_seconds: Number((rows[0]?.held ?? 0).toFixed(2)),
        offers: rows.length,
        seconds_after_deadline: Number(
          (rows[1]?.since_deadline ?? 0).toFixed(1),
        ),
        ...judgeReoffer(rows, rows[0]?.status === 'DELIVERED'),
      });
    }
    checks.push({
      name: 'ignored offers expire, release their slot and are offered again fairly',
      passed: expiry.length === refusals && expiry.every((e) => e.passed),
      evidence: { orders: expiry },
    });

    const { silence } = this;
    let quiet: Record<string, number> = {};
    if (silence?.resumedAt) {
      const { rider, lastReceivedAt: last, resumedAt } = silence;
      const { rows } = await sql<Record<string, number>>`
        WITH span AS (SELECT ${last}::timestamptz AS last,
          ${last}::timestamptz+interval '60 seconds' AS stale,${resumedAt}::timestamptz AS resumed),
        mine AS (SELECT d.* FROM dispatch_offers d WHERE d.rider_id=${rider.actor.id})
        SELECT extract(epoch FROM resumed-last)::float8 AS silent_seconds,
          (SELECT count(*)::int FROM mine WHERE created_at>=stale AND created_at<resumed) AS offers_while_stale,
          (SELECT count(*)::int FROM dispatch_offers WHERE created_at>=stale AND created_at<resumed) AS offers_to_others,
          (SELECT count(*)::int FROM mine WHERE accepted_at<=last AND state='COMPLETED' AND resolved_at>last) AS kept_and_delivered,
          (SELECT count(*)::int FROM mine WHERE accepted_at<=last AND state='CANCELLED') AS revoked,
          (SELECT count(*)::int FROM mine WHERE created_at>=resumed AND accepted_at IS NOT NULL) AS accepted_after_recovery
        FROM span`.execute(db);
      quiet = rows[0]!;
    }
    checks.push({
      name: 'a rider without fresh GPS gets no new offers until a fresh report',
      passed:
        quiet.offers_while_stale === 0 &&
        quiet.offers_to_others! > 0 &&
        quiet.silent_seconds! > freshSeconds &&
        quiet.accepted_after_recovery! > 0,
      evidence: {
        rider: silence?.rider.actor.alias ?? null,
        free_slot_seconds: silence?.idleSeconds ?? 0,
        ...quiet,
      },
    });
    checks.push({
      name: 'silence does not revoke accepted work',
      passed: quiet.revoked === 0 && quiet.kept_and_delivered === silence?.held,
      evidence: { held: silence?.held ?? 0 },
    });

    const { restart } = this;
    const missing = metrics.get('tracking.lifecycle.missing');
    const resumed = metrics.get('tracking.resumed');
    const later = metrics.get('orders.delivered') - (restart?.delivered ?? 0);
    checks.push({
      name: 'streams resume from their cursor after an API restart',
      passed: restart !== undefined && resumed > 0 && !missing && later > 0,
      evidence: {
        open_streams: restart?.streams ?? 0,
        restart_seconds: restart?.seconds ?? null,
        resumed,
        missing_lifecycle_events: missing,
        delivered_afterwards: later,
        tolerated: this.tolerated,
      },
    });

    const { outage } = this;
    let queue: Record<string, number> = {};
    if (outage) {
      const { rows } = await sql<Record<string, number>>`
        SELECT count(*)::int AS queued,
          count(*) FILTER(WHERE d.first>=${outage.startedAt})::int AS offered_after_restart,
          count(*) FILTER(WHERE o.status='DELIVERED')::int AS delivered,
          count(*) FILTER(WHERE d.accepted>1)::int AS duplicates,
          extract(epoch FROM min(d.first)-${outage.startedAt}::timestamptz)::float8 AS first_offer_seconds,
          (SELECT count(*)::int FROM dispatch_offers WHERE created_at>${outage.stoppedAt} AND created_at<${outage.startedAt}) AS offers_during_outage
        FROM orders o LEFT JOIN LATERAL (SELECT min(created_at) AS first,count(accepted_at) AS accepted
          FROM dispatch_offers WHERE order_id=o.id) d ON true
        WHERE o.id=ANY(${outage.queued}::uuid[])`.execute(db);
      queue = rows[0]!;
    }
    checks.push({
      name: 'queued READY orders survive a worker restart without duplicates',
      passed:
        queue.queued! >= 5 &&
        queue.offered_after_restart === queue.queued &&
        queue.delivered === queue.queued &&
        queue.duplicates === 0 &&
        queue.offers_during_outage === 0,
      evidence: queue,
    });
    return checks;
  }
}

async function databaseTime(db: Db) {
  const { rows } = await sql<{
    at: Date;
  }>`SELECT clock_timestamp() AS at`.execute(db);
  return rows[0]!.at;
}

async function waitingOrders(db: Db) {
  const { rows } = await sql<{ id: string }>`SELECT q.order_id AS id
    FROM dispatch_requests q WHERE q.assigned_at IS NULL AND q.invalidated_at IS NULL
      AND NOT EXISTS (SELECT FROM dispatch_offers d WHERE d.order_id=q.order_id)`.execute(
    db,
  );
  return rows.map((row) => row.id);
}
