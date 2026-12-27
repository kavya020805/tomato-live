import type { Point } from '../../src/batching/planner.ts';
import type { SimulatorConfig } from '../../scripts/simulator/config.ts';
import { Metrics } from '../../scripts/simulator/metrics.ts';
import { Rider } from '../../scripts/simulator/rider.ts';
import type { World } from '../../scripts/simulator/world.ts';

export interface VirtualOrder {
  alias: string;
  pickup: Point;
  delivery: Point;
  /** Earliest offer time. The offer also needs a free slot. */
  offeredAt: number;
}

/**
 * Drives the real rider actor against a stub API on a virtual clock, so
 * minutes of travel take milliseconds and every run is identical.
 */
export async function driveRider(
  config: Pick<
    SimulatorConfig,
    'timeScale' | 'overdueSeconds' | 'pollMs' | 'gpsSeconds'
  > &
    Partial<Pick<SimulatorConfig, 'seed' | 'patrolMeters'>>,
  home: Point,
  orders: VirtualOrder[],
  capacity = 2,
) {
  let now = 0;
  const queue: { at: number; wake: () => void }[] = [];
  const until = (at: number) =>
    new Promise<void>((wake) => {
      const place = queue.findIndex((item) => item.at > at);
      queue.splice(place < 0 ? queue.length : place, 0, { at, wake });
    });
  const held = new Set<string>();
  const done = new Set<string>();
  const log: { at: number; stage: string; order: string }[] = [];
  const metrics = new Metrics();
  const reply = (body: unknown) => ({
    body,
    outcome: 'ok',
    attempts: 1,
    startedAt: now,
    finishedAt: now,
  });
  const world = {
    config,
    metrics,
    scenario: { riders: [home] },
    timeline: { add() {} },
    hooks: { reportsGps: () => true, acceptsOffer: () => true },
    clock: {
      now: () => now,
      until,
      after: (ms: number) => until(now + ms),
      check() {},
      stopped: new Promise<void>(() => {}),
    },
    orders: new Map(
      orders.map((order) => [
        order.alias,
        { id: order.alias, spec: order, pickup: order.pickup, at: {} },
      ]),
    ),
    client: {
      async get(operation: string) {
        if (operation === 'rider.route')
          return reply({
            state: 'INDEPENDENT',
            order_ids: [...held],
            route_id: null,
            version: null,
            stops: [],
            next_stop: null,
          });
        const open = orders.filter(
          ({ alias, offeredAt }) =>
            offeredAt <= now && !held.has(alias) && !done.has(alias),
        );
        return reply({
          offers: open
            .slice(0, capacity - held.size)
            .map(({ alias }) => ({ offer_id: alias, order_id: alias })),
        });
      },
      async post(operation: string, path: string) {
        if (operation === 'offer.accept') held.add(path.split('/').at(-2)!);
        return reply({ received_at: String(now) });
      },
    },
    async transition(record: { id: string }, _: string, status: string) {
      if (status === 'DELIVERED') {
        held.delete(record.id);
        done.add(record.id);
      }
      return reply({});
    },
    advance(record: { id: string }, stage: string, at: number) {
      log.push({ at, stage, order: record.id });
    },
  } as unknown as World;
  const rider = new Rider(world, {
    id: 'rider',
    token: 'none',
    alias: 'R001',
    index: 0,
    home,
    capacity,
  });
  void rider.start();
  while (done.size < orders.length) {
    // Let every pending continuation settle before time moves on.
    await new Promise((resolve) => setImmediate(resolve));
    const next = queue.shift();
    if (!next) throw new Error('The rider stopped');
    now = Math.max(now, next.at);
    if (now > 7_200_000) throw new Error('The rider never finished');
    next.wake();
  }
  const at = (order: string, stage: string) =>
    log.find((entry) => entry.order === order && entry.stage === stage)!.at;
  return {
    metrics,
    activity: rider.activity,
    finishedAt: now,
    at,
    pickupWait: (order: string) =>
      at(order, 'pickedUp') - at(order, 'assigned'),
    collectedBefore: (order: string) =>
      log.filter(
        ({ at: time, stage }) =>
          stage === 'pickedUp' && time < at(order, 'pickedUp'),
      ).length,
  };
}
