import type { Point } from '../../src/batching/planner.ts';
import type { Client, Reply } from './client.ts';
import type { Clock } from './clock.ts';
import type { SimulatorConfig } from './config.ts';
import type { Metrics } from './metrics.ts';
import type { EventType, Timeline } from './report.ts';
import type { OrderSpec, Scenario } from './scenario.ts';
import type { Tracker } from './tracking.ts';

export interface Actor {
  id: string;
  token: string;
}
export type Stage =
  | 'created'
  | 'paid'
  | 'accepted'
  | 'ready'
  | 'assigned'
  | 'pickedUp'
  | 'delivered'
  | 'cancelled';

export interface OrderRecord {
  spec: OrderSpec;
  id: string;
  customer: Actor;
  restaurant: Actor;
  pickup: Point;
  /** Run-clock milliseconds at which checkout was actually sent. */
  submittedAt: number;
  /** Run-clock milliseconds of each confirmed response. */
  at: Partial<Record<Stage, number>>;
}

/** Defaults model healthy actors. faults.ts supplies the deliberate failures. */
export interface Hooks {
  reportsGps(rider: string): boolean;
  acceptsOffer(rider: string, order: string): boolean;
}
export const healthy: Hooks = {
  reportsGps: () => true,
  acceptsOffer: () => true,
};

const events: Record<Stage, EventType> = {
  created: 'order_created',
  paid: 'payment_confirmed',
  accepted: 'order_accepted',
  ready: 'order_ready',
  assigned: 'assignment_accepted',
  pickedUp: 'order_picked_up',
  delivered: 'order_delivered',
  cancelled: 'order_cancelled',
};

export type Transition =
  'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';

/** State shared by every actor. Only confirmed API responses change it. */
export class World {
  readonly config: SimulatorConfig;
  readonly scenario: Scenario;
  readonly clock: Clock;
  readonly client: Client;
  readonly metrics: Metrics;
  readonly timeline: Timeline;
  readonly tracker: Tracker | undefined;
  readonly hooks: Hooks;
  readonly orders = new Map<string, OrderRecord>();
  /** Run-clock time of the first scheduled arrival. */
  begunAt = 0;
  /** Resolves when every scheduled order reaches a terminal state. */
  readonly finished = Promise.withResolvers<void>();
  onAdvance: (record: OrderRecord, stage: Stage) => void = () => {};
  private remaining: number;

  constructor(parts: {
    config: SimulatorConfig;
    scenario: Scenario;
    clock: Clock;
    client: Client;
    metrics: Metrics;
    timeline: Timeline;
    tracker: Tracker | undefined;
    hooks: Hooks;
  }) {
    this.config = parts.config;
    this.scenario = parts.scenario;
    this.clock = parts.clock;
    this.client = parts.client;
    this.metrics = parts.metrics;
    this.timeline = parts.timeline;
    this.tracker = parts.tracker;
    this.hooks = parts.hooks;
    this.remaining = parts.scenario.orders.length;
  }

  advance(record: OrderRecord, stage: Stage, at: number, rider?: string) {
    if (record.at[stage] !== undefined) return;
    record.at[stage] = at;
    this.metrics.count('orders.' + stage);
    const { spec } = record;
    this.timeline.add(at, events[stage], 'api', {
      order: spec.alias,
      ...(rider ? { rider } : {}),
      ...(stage === 'created'
        ? {
            customer: this.scenario.customers[spec.customer]!.alias,
            restaurant: this.scenario.restaurants[spec.restaurant]!.alias,
            cohort: spec.cohort,
            point: spec.delivery,
          }
        : {}),
    });
    this.onAdvance(record, stage);
    if (stage === 'delivered' || stage === 'cancelled')
      if (--this.remaining === 0) this.finished.resolve();
  }

  async transition(
    record: OrderRecord,
    token: string,
    status: Transition,
    expected: string[] = [],
  ): Promise<Reply<{ status: string; refund_required: boolean }>> {
    const reply = await this.client.post<{
      status: string;
      refund_required: boolean;
    }>('order.status.' + status, `/api/orders/${record.id}/status`, {
      token,
      json: {
        status,
        ...(status === 'CANCELLED' ? { reason: 'Simulated cancellation' } : {}),
      },
      expected,
      settled: ['INVALID_ORDER_TRANSITION', 'ORDER_ALREADY_TERMINAL'],
    });
    if (reply.outcome === 'ok')
      this.tracker?.lifecycle.sent(`${record.id} ${status}`, reply.startedAt);
    return reply;
  }

  outcomes() {
    const result = new Map<string, 'DELIVERED' | 'CANCELLED'>();
    for (const [id, { at }] of this.orders)
      if (at.delivered !== undefined) result.set(id, 'DELIVERED');
      else if (at.cancelled !== undefined) result.set(id, 'CANCELLED');
    return result;
  }
}
