import type { Batch, OrderState, ReplayState } from './state.ts';
import type { Timeline } from './timeline.ts';
import type { PressureLevel, RouteStop } from './types.ts';

export const stages = [
  'kitchen',
  'waiting',
  'assigned',
  'onway',
  'delivered',
  'cancelled',
] as const;
export type Stage = (typeof stages)[number];

/** Null before the order was placed. */
export function stageOf(order: OrderState): Stage | null {
  if (order.placedAt === null) return null;
  if (order.cancelledAt !== null) return 'cancelled';
  if (order.deliveredAt !== null) return 'delivered';
  if (order.pickedUpAt !== null) return 'onway';
  if (order.assignedAt !== null) return 'assigned';
  if (order.readyAt !== null) return 'waiting';
  return 'kitchen';
}

export const isActive = (stage: Stage | null) =>
  stage !== null && stage !== 'delivered' && stage !== 'cancelled';

export type Summary = {
  stages: Record<Stage, number>;
  placed: number;
  active: number;
  workingRiders: number;
  riders: number;
  activeBatches: number;
  pressure: { level: PressureLevel | null; zones: number };
};

/** Current counts, derived only from events at or before the playhead. */
export function summarize(state: ReplayState): Summary {
  const counts: Summary['stages'] = {
    kitchen: 0,
    waiting: 0,
    assigned: 0,
    onway: 0,
    delivered: 0,
    cancelled: 0,
  };
  let placed = 0;
  let active = 0;
  for (const order of state.orders.values()) {
    const stage = stageOf(order);
    if (!stage) continue;
    placed += 1;
    counts[stage] += 1;
    if (isActive(stage)) active += 1;
  }
  let workingRiders = 0;
  for (const rider of state.riders.values())
    if (rider.active.length) workingRiders += 1;
  let activeBatches = 0;
  for (const batch of state.batches.values())
    if (batchPhase(batch, state) === 'active') activeBatches += 1;
  const levels = state.surge?.levels ?? {};
  const level =
    (['CRITICAL', 'HIGH', 'NORMAL'] as const).find((l) => levels[l]) ?? null;
  return {
    stages: counts,
    placed,
    active,
    workingRiders,
    riders: state.riders.size,
    activeBatches,
    pressure: { level, zones: level ? (levels[level] ?? 0) : 0 },
  };
}

/** Time at which a stop was completed, or null while it is outstanding. */
export function stopDoneAt(stop: RouteStop, state: ReplayState): number | null {
  const order = state.orders.get(stop.order);
  if (!order) return null;
  return stop.type === 'PICKUP' ? order.pickedUpAt : order.deliveredAt;
}

export type BatchPhase = 'active' | 'finishing' | 'complete';

/** The shared route ends when its first order finishes. */
export function batchPhase(batch: Batch, state: ReplayState): BatchPhase {
  const open = batch.orders.filter((alias) => {
    const order = state.orders.get(alias);
    return order?.deliveredAt === null && order.cancelledAt === null;
  }).length;
  if (open === batch.orders.length) return 'active';
  return open === 0 ? 'complete' : 'finishing';
}

/** `number` is the recommended position, or null when nothing recommends one. */
export type NumberedStop = RouteStop & { number: number | null };

export const batchStops = (batch: Batch): NumberedStop[] =>
  batch.stops.map((stop, index) => ({ ...stop, number: index + 1 }));

/**
 * What a rider still has to do. Stops are numbered while a confirmed route
 * recommends their order, or when a single order leaves only one sequence. Two
 * independent orders have no recorded sequence, so theirs stay unnumbered.
 */
export function itineraryOf(alias: string, state: ReplayState): NumberedStop[] {
  const rider = state.riders.get(alias);
  if (!rider) return [];
  const batch = rider.batchId ? state.batches.get(rider.batchId) : undefined;
  const single = rider.active.length === 1;
  const stops = batch
    ? batchStops(batch)
    : rider.active.flatMap((order): NumberedStop[] => [
        { order, type: 'PICKUP', number: single ? 1 : null },
        { order, type: 'DELIVERY', number: single ? 2 : null },
      ]);
  return stops.filter((stop) => stopDoneAt(stop, state) === null);
}

export function batchOfOrder(
  alias: string,
  state: ReplayState,
): Batch | undefined {
  for (const batch of state.batches.values())
    if (batch.orders.includes(alias)) return batch;
  return undefined;
}

export type Moments = {
  /** First confirmed batch, if the recording has one. */
  firstBatch: { at: number; batch: Batch } | null;
  /** Every confirmed batch in time order. */
  batches: Batch[];
  /** Where playback begins, so the first view already shows work. */
  opening: number;
};

export function findMoments(timeline: Timeline): Moments {
  const batches = [
    ...timeline.stateAt(timeline.duration).batches.values(),
  ].sort((a, b) => a.confirmedAt - b.confirmedAt);
  const first = batches[0];
  const assignment = timeline.events.find(
    ({ type }) => type === 'assignment_accepted',
  );
  return {
    batches,
    firstBatch: first ? { at: first.confirmedAt, batch: first } : null,
    opening: first?.confirmedAt ?? assignment?.t_ms ?? 0,
  };
}

export type Load = { t: number; active: number; waiting: number };

/** Orders in progress over the whole recording, sampled for the scrubber. */
export function loadSeries(timeline: Timeline, samples: number): Load[] {
  return Array.from({ length: samples + 1 }, (_, index) => {
    const t = (timeline.duration * index) / samples;
    const { active, stages: counts } = summarize(timeline.stateAt(t));
    return { t, active, waiting: counts.waiting };
  });
}

/** Highest load the recorded pressure snapshots reached. */
export function peakPressure(timeline: Timeline) {
  let peak = { waiting: 0, freeSlots: Number.POSITIVE_INFINITY };
  for (const event of timeline.events)
    if (event.type === 'surge_snapshot')
      peak = {
        waiting: Math.max(peak.waiting, event.detail.waiting),
        freeSlots: Math.min(peak.freeSlots, event.detail.free_slots),
      };
  return Number.isFinite(peak.freeSlots) ? peak : null;
}
