import { meters, type Point } from '../../src/batching/planner.ts';
import { ignoreStopped } from './client.ts';
import {
  chooseStop,
  createLeg,
  positionAt,
  progress,
  serviceMs,
  type Leg,
  type Stop,
  type Task,
} from './movement.ts';
import { patrol } from './scenario.ts';
import type { OrderRecord, World } from './world.ts';

export interface RiderActor {
  id: string;
  token: string;
  alias: string;
  index: number;
  home: Point;
  capacity: number;
}
interface Guidance {
  state: 'ACTIVE' | 'INDEPENDENT' | 'NONE';
  order_ids: string[];
  route_id: string | null;
  version: number | null;
  stops: Stop[];
  next_stop: Stop | null;
}

/** One rider: a GPS beacon, an offer poller and a driver share this state. */
export class Rider {
  readonly actor: RiderActor;
  private readonly world: World;
  private readonly work = new Map<string, Task & { record: OrderRecord }>();
  private readonly finished = new Set<string>();
  private readonly declined = new Set<string>();
  private leg: Leg;
  private changed = Promise.withResolvers<void>();
  private publishing: Promise<unknown> = Promise.resolve();
  private route = '';
  private revision = 0;
  private reported: Point | undefined;
  /** Confirmed reports, and those that show a new position. */
  readonly activity = { reports: 0, moved: 0, meters: 0, lastReceivedAt: '' };

  constructor(world: World, actor: RiderActor) {
    this.world = world;
    this.actor = actor;
    this.leg = createLeg(actor.home, actor.home, 0, 1);
  }

  private get path() {
    return '/api/riders/' + this.actor.id;
  }
  /** Orders this rider holds now, and has ever held. */
  get load() {
    return this.work.size;
  }
  get assignments() {
    return this.work.size + this.finished.size;
  }
  get position() {
    return positionAt(this.leg, this.world.clock.now());
  }

  // Reports are serialized. Two in flight could arrive out of order, and the
  // API correctly rejects the older one.
  publish() {
    const next = this.publishing
      .catch(() => {})
      .then(async () => {
        const { client, metrics, tracker, timeline, hooks } = this.world;
        if (!hooks.reportsGps(this.actor.alias)) {
          metrics.count('gps.withheld');
          return;
        }
        const point = this.position;
        const reply = await client.post<{ received_at: string }>(
          'rider.location',
          this.path + '/location',
          {
            token: this.actor.token,
            json: point,
            expected: ['STALE_LOCATION'],
          },
        );
        if (reply.outcome !== 'ok') return;
        const { activity, reported } = this;
        activity.reports++;
        activity.lastReceivedAt = reply.body.received_at;
        if (
          reported &&
          (reported.lat !== point.lat || reported.lng !== point.lng)
        ) {
          activity.moved++;
          activity.meters += meters(reported, point);
        }
        this.reported = point;
        tracker?.gps.sent(
          `${this.actor.id} ${reply.body.received_at}`,
          reply.startedAt,
        );
        timeline.add(reply.finishedAt, 'rider_moved', 'api', {
          rider: this.actor.alias,
          point,
        });
      });
    this.publishing = next;
    return next;
  }

  /** Runs until the world stops. Any other error fails the run. */
  async start() {
    await Promise.all(
      [this.beacon(), this.poll(), this.drive()].map((task) =>
        task.catch(ignoreStopped),
      ),
    );
  }

  private async beacon() {
    const { clock, config, scenario } = this.world;
    const cadence = config.gpsSeconds * 1000;
    // Independent phones do not report in step.
    let next =
      clock.now() + (this.actor.index / scenario.riders.length) * cadence;
    for (;;) {
      await clock.until(next);
      await this.publish();
      // A slow response skips a beat rather than sending a burst.
      next = Math.max(next + cadence, clock.now());
    }
  }

  private async poll() {
    const { clock, client, config, metrics, scenario } = this.world;
    await clock.after(
      (this.actor.index / scenario.riders.length) * config.pollMs,
    );
    for (;;) {
      // Accepted work already fills every slot, so no offer can exist.
      if (this.work.size < this.actor.capacity) {
        const { body } = await client.get<{
          offers: { offer_id: string; order_id: string }[];
        }>('rider.offers', this.path + '/offers', { token: this.actor.token });
        for (const offer of body.offers) {
          if (this.declined.has(offer.offer_id)) continue;
          metrics.count('offers.observed');
          await this.consider(offer);
        }
      }
      await clock.after(config.pollMs);
    }
  }

  private async consider(offer: { offer_id: string; order_id: string }) {
    const { client, clock, hooks, metrics, timeline, orders } = this.world;
    const record = orders.get(offer.order_id);
    if (!record) throw new Error('Offer for an unknown order');
    const { alias } = record.spec;
    timeline.add(clock.now(), 'offer_observed', 'api', {
      order: alias,
      rider: this.actor.alias,
    });
    if (!hooks.acceptsOffer(this.actor.alias, alias)) {
      this.declined.add(offer.offer_id);
      metrics.count('offers.ignored');
      return;
    }
    // The route planner starts from the last report, so send a current one.
    await this.publish();
    const accept = (intentional: boolean) =>
      client.post<{ status: string }>(
        'offer.accept',
        `${this.path}/offers/${offer.offer_id}/accept`,
        {
          token: this.actor.token,
          json: {},
          expected: ['OFFER_UNAVAILABLE'],
          intentional,
        },
      );
    const reply = await accept(false);
    if (reply.outcome !== 'ok') {
      // Expired, cancelled or superseded. The worker owns what happens next.
      this.declined.add(offer.offer_id);
      metrics.count('offers.lost');
      return;
    }
    this.assign(record, reply.finishedAt);
    // A repeated acceptance must acknowledge the same active assignment.
    if (record.spec.replay && (await accept(true)).outcome === 'ok')
      metrics.count('replays.acceptance');
  }

  private assign(record: OrderRecord, at: number) {
    const { id, spec } = record;
    if (this.work.has(id) || this.finished.has(id)) return;
    this.work.set(id, {
      id,
      index: Number(spec.alias.slice(1)),
      pickup: record.pickup,
      delivery: spec.delivery,
      onboard: false,
      acceptedAt: at,
      record,
    });
    this.world.advance(record, 'assigned', at, this.actor.alias);
    this.revision++;
    this.changed.resolve();
    this.changed = Promise.withResolvers<void>();
  }

  private drop(id: string) {
    this.work.delete(id);
    this.finished.add(id);
  }

  private async guidance(): Promise<Guidance> {
    const { client, timeline, orders, metrics } = this.world;
    const known = [...this.work.keys()];
    const { body, finishedAt } = await client.get<Guidance>(
      'rider.route',
      this.path + '/route',
      { token: this.actor.token },
    );
    // The API is authoritative about ownership in both directions.
    for (const id of known)
      if (!body.order_ids.includes(id)) {
        metrics.count('assignments.withdrawn');
        this.drop(id);
      }
    for (const id of body.order_ids) {
      const record = orders.get(id);
      if (!record) throw new Error('Route contains an unknown order');
      this.assign(record, finishedAt);
    }
    const version = body.route_id ? `${body.route_id} ${body.version}` : '';
    if (body.route_id && !this.route.startsWith(body.route_id)) {
      metrics.count('routes.confirmed');
      timeline.add(finishedAt, 'route_confirmed', 'api', {
        rider: this.actor.alias,
        detail: {
          version: body.version,
          stops: body.stops.map((stop) => ({
            order: orders.get(stop.order_id)?.spec.alias,
            type: stop.type,
          })),
        },
      });
    } else if (version && version !== this.route)
      metrics.count('routes.revised');
    this.route = version;
    return body;
  }

  /** Resolves false when new work arrives before the destination. */
  private async travel(
    to: Point,
    purpose: 'delivery' | 'reposition' | 'patrol',
  ) {
    const { clock, config, metrics } = this.world;
    const interrupted = this.changed.promise;
    const leg = createLeg(this.position, to, clock.now(), config.timeScale);
    this.leg = leg;
    const arrived = await Promise.race([
      clock.until(leg.startedAt + leg.durationMs).then(() => true),
      interrupted.then(() => false),
    ]);
    const now = clock.now();
    metrics.count(
      'meters.' + purpose,
      leg.meters * (arrived ? 1 : progress(leg, now)),
    );
    const at = arrived ? to : positionAt(leg, now);
    this.leg = createLeg(at, at, now, config.timeScale);
    return arrived;
  }

  private async drive() {
    const { clock, config, metrics } = this.world;
    const { patrolMeters } = config;
    const cruise = patrolMeters
      ? patrol(config.seed, this.actor.index, this.actor.home, patrolMeters)
      : undefined;
    for (;;) {
      if (!this.work.size) {
        // An idle rider waits for a moment, then returns to its own area. A
        // patrolling one keeps cruising there until an offer is accepted.
        const { lat, lng } = this.position;
        const { home } = this.actor;
        const wake = this.changed.promise;
        if (!cruise && lat === home.lat && lng === home.lng) {
          await Promise.race([wake, clock.stopped]);
          clock.check();
        } else if (
          await Promise.race([
            clock.after(config.pollMs * 2).then(() => true),
            wake.then(() => false),
          ])
        )
          if (!this.work.size)
            await (cruise
              ? this.travel(cruise(), 'patrol')
              : this.travel(home, 'reposition'));
        continue;
      }
      const { revision } = this;
      const route = await this.guidance();
      // An acceptance during the read can have replaced this guidance.
      if (revision !== this.revision || !this.work.size) continue;
      const tasks = [...this.work.values()];
      const stop = chooseStop(this.position, tasks, route.next_stop, {
        now: clock.now(),
        timeScale: config.timeScale,
        overdueSeconds: config.overdueSeconds,
      });
      if (!route.next_stop && tasks.length > 1) {
        metrics.count('stops.independent');
        // Shows how often the age rule replaced the nearest stop.
        const nearest = chooseStop(this.position, tasks, null);
        if (nearest.order_id !== stop.order_id)
          metrics.count('stops.protected');
      }
      // New work can change the best next stop, so plan again from here.
      if (!(await this.travel(stop, 'delivery'))) continue;
      await this.publish();
      await clock.after(serviceMs(stop.type, config.timeScale));
      await this.complete(this.work.get(stop.order_id)!, stop.type);
    }
  }

  private async complete(
    task: Task & { record: OrderRecord },
    type: Stop['type'],
  ) {
    const picked = type === 'PICKUP';
    const reply = await this.world.transition(
      task.record,
      this.actor.token,
      picked ? 'PICKED_UP' : 'DELIVERED',
      // An administrator can cancel READY work while the rider is on the way.
      ['ASSIGNMENT_REQUIRED', 'ORDER_ALREADY_TERMINAL'],
    );
    if (reply.outcome !== 'ok' && reply.attempts === 1) {
      this.world.metrics.count('assignments.withdrawn');
      return this.drop(task.id);
    }
    if (picked) task.onboard = true;
    else this.drop(task.id);
    this.world.advance(
      task.record,
      picked ? 'pickedUp' : 'delivered',
      reply.finishedAt,
      this.actor.alias,
    );
  }
}
