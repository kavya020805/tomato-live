import {
  frameParser,
  trackingPath,
  type SseFrame,
} from '../../test/support/sse.ts';
import type { Client } from './client.ts';
import { Stopped, type Clock } from './clock.ts';
import type { Metrics } from './metrics.ts';
import { rejectRedirect } from './safety.ts';

/** Bounded per-order state. Frames themselves are never retained. */
export interface FollowState {
  orderId: string;
  lastEventId?: string;
  /** Lifecycle sequence already covered when the first snapshot arrived. */
  baseline?: number;
  finalSequence?: number;
  seen: Set<number>;
  rider: string | null;
  assignedAt: number;
  lastLocation?: string;
  terminal?: 'completed' | 'cancelled';
}
export const newState = (orderId: string): FollowState => ({
  orderId,
  seen: new Set(),
  rider: null,
  assignedAt: Infinity,
});

export type FrameKind =
  | 'heartbeat'
  | 'foreign'
  | 'snapshot'
  | 'lifecycle'
  | 'duplicate'
  | 'payment'
  | 'assignment'
  | 'location'
  | 'location_cleared'
  | 'eta'
  | 'control';

export function applyFrame(
  state: FollowState,
  frame: SseFrame,
  now: number,
): FrameKind {
  const { event, data } = frame;
  if (event === 'heartbeat') return 'heartbeat';
  if (event === 'stream_closed') return 'control';
  // A frame about any other order would be a privacy failure.
  if (data.order_id !== state.orderId) return 'foreign';
  if (frame.id) state.lastEventId = frame.id;
  const finish = (status: unknown, sequence: number) => {
    if (status !== 'DELIVERED' && status !== 'CANCELLED') return;
    state.terminal = status === 'DELIVERED' ? 'completed' : 'cancelled';
    state.finalSequence = sequence;
  };
  switch (event) {
    case 'snapshot': {
      const sequence = Number(data.sequence);
      state.baseline ??= sequence;
      state.rider = (data.rider_id as string | null) ?? null;
      finish(data.status, sequence);
      return 'snapshot';
    }
    case 'status':
    case 'completed':
    case 'cancelled': {
      const sequence = Number(data.sequence);
      finish(data.status, sequence);
      if (state.seen.has(sequence)) return 'duplicate';
      state.seen.add(sequence);
      return 'lifecycle';
    }
    case 'payment':
      return 'payment';
    case 'assignment':
      state.rider = data.rider_id as string | null;
      if (state.rider) state.assignedAt = now;
      return 'assignment';
    case 'location': {
      const location = data.location as { received_at: string } | null;
      if (!location) return 'location_cleared';
      if (location.received_at === state.lastLocation) return 'duplicate';
      state.lastLocation = location.received_at;
      return 'location';
    }
    case 'eta':
      return 'eta';
    default:
      return 'control';
  }
}

/** Lifecycle events that the stream owed the customer but never delivered. */
export function missingLifecycle(state: FollowState) {
  if (state.baseline === undefined || state.finalSequence === undefined) return;
  let received = 0;
  for (const sequence of state.seen) if (sequence > state.baseline) received++;
  const expected = Math.max(0, state.finalSequence - state.baseline);
  return { expected, received, missing: Math.max(0, expected - received) };
}

/**
 * Pairs a request start with the matching frame. The stream may win the race
 * against the HTTP response, so either side can arrive first.
 */
export class Matcher {
  private readonly starts = new Map<string, number>();
  private readonly early = new Map<string, { at: number; after: number }[]>();
  private readonly observe: (ms: number) => void;
  private readonly limit: number;
  constructor(observe: (ms: number) => void, limit = 4096) {
    this.observe = observe;
    this.limit = limit;
  }
  private trim(map: Map<string, unknown>) {
    if (map.size > this.limit) map.delete(map.keys().next().value!);
  }
  sent(key: string, startedAt: number) {
    this.starts.set(key, startedAt);
    this.trim(this.starts);
    for (const { at, after } of this.early.get(key) ?? [])
      if (startedAt > after) this.observe(at - startedAt);
    this.early.delete(key);
  }
  /** Ignores requests that started before `after`. Those frames are replays. */
  seen(key: string, at: number, after = -Infinity) {
    const startedAt = this.starts.get(key);
    if (startedAt !== undefined) {
      if (startedAt > after) this.observe(at - startedAt);
      return;
    }
    this.early.set(key, [...(this.early.get(key) ?? []), { at, after }]);
    this.trim(this.early);
  }
}

const connectTimeoutMs = 10_000;
// Three missed heartbeats at the default 15 second interval.
const silenceMs = 45_000;
export const maxReconnects = 10;

export class Tracker {
  readonly gps: Matcher;
  readonly lifecycle: Matcher;
  private readonly client: Client;
  private readonly clock: Clock;
  private readonly metrics: Metrics;
  private readonly open = new Map<AbortController, { heard: number }>();
  private readonly running = new Set<Promise<void>>();
  private closing = false;
  /** Called with every estimate a customer receives. */
  onEta: (orderId: string, eta: Record<string, unknown>, at: number) => void =
    () => {};

  constructor(client: Client, clock: Clock, metrics: Metrics) {
    this.client = client;
    this.clock = clock;
    this.metrics = metrics;
    this.gps = new Matcher((ms) => metrics.observe('tracking.gps_to_sse', ms));
    this.lifecycle = new Matcher((ms) =>
      metrics.observe('tracking.lifecycle_to_sse', ms),
    );
  }

  /** Resolves once the first snapshot has arrived. */
  async follow(orderId: string, token: string) {
    const opened = Promise.withResolvers<void>();
    const task = this.run(orderId, token, opened.resolve).catch((error) => {
      opened.reject(error);
      if (!(error instanceof Stopped)) throw error;
    });
    this.running.add(task);
    void task.finally(() => this.running.delete(task)).catch(() => {});
    task.catch(() => {});
    await opened.promise;
  }

  private async run(orderId: string, token: string, opened: () => void) {
    const state = newState(orderId);
    for (let attempt = 0; ; attempt++) {
      if (attempt) {
        if (attempt > maxReconnects) {
          this.metrics.count('tracking.abandoned');
          throw new Error('Tracking could not be restored');
        }
        this.metrics.count('tracking.reconnects');
        await this.clock.after(Math.min(5000, 500 * 2 ** (attempt - 1)));
      }
      if (this.closing) throw new Stopped();
      const ended = await this.connect(state, token, opened);
      if (state.terminal) {
        const result = missingLifecycle(state);
        this.metrics.count('tracking.terminal');
        this.metrics.count(
          'tracking.lifecycle.expected',
          result?.expected ?? 0,
        );
        this.metrics.count(
          'tracking.lifecycle.received',
          result?.received ?? 0,
        );
        this.metrics.count('tracking.lifecycle.missing', result?.missing ?? 0);
        return;
      }
      if (this.closing) throw new Stopped();
      this.metrics.count('tracking.disconnects.' + ended);
    }
  }

  private async connect(state: FollowState, token: string, opened: () => void) {
    const abort = new AbortController();
    const stream = { heard: this.clock.now() + connectTimeoutMs - silenceMs };
    this.open.set(abort, stream);
    const startedAt = this.clock.now();
    try {
      const response = await fetch(
        this.client.url(trackingPath(state.orderId)),
        {
          redirect: 'manual',
          signal: abort.signal,
          headers: {
            authorization: 'Bearer ' + token,
            ...(state.lastEventId
              ? { 'last-event-id': state.lastEventId }
              : {}),
          },
        },
      );
      rejectRedirect(response.status, response.headers.get('location'));
      if (response.status !== 200 || !response.body) {
        await response.body?.cancel();
        this.metrics.count(`tracking.refused.${response.status}`);
        return 'refused';
      }
      this.metrics.count('tracking.opened');
      if (state.lastEventId) this.metrics.count('tracking.resumed');
      this.metrics.observe('tracking.connect', this.clock.now() - startedAt);
      const parse = frameParser();
      let first = true;
      for await (const text of response.body.pipeThrough(
        new TextDecoderStream(),
      )) {
        const now = this.clock.now();
        stream.heard = now;
        for (const frame of parse(text)) {
          const kind = applyFrame(state, frame, now);
          this.metrics.count('tracking.frames.' + kind);
          if (kind === 'snapshot' && first) {
            first = false;
            this.metrics.observe('tracking.snapshot', now - startedAt);
            opened();
          }
          if (kind === 'lifecycle')
            this.lifecycle.seen(`${state.orderId} ${frame.data.status}`, now);
          // Assignment replays the last known position, which is older.
          if (kind === 'location' && state.rider)
            this.gps.seen(
              `${state.rider} ${state.lastLocation}`,
              now,
              state.assignedAt,
            );
          if (kind === 'eta') {
            const eta = frame.data.eta as Record<string, unknown>;
            if (eta.shared_delivery)
              this.metrics.count('tracking.frames.eta_shared');
            this.onEta(state.orderId, eta, now);
          }
        }
      }
      return 'closed';
    } catch (error) {
      if (abort.signal.aborted || error instanceof TypeError) return 'failed';
      throw error;
    } finally {
      this.open.delete(abort);
    }
  }

  /** Called from the shared sampler, not from one timer per stream. */
  sweep() {
    const now = this.clock.now();
    for (const [abort, stream] of this.open)
      if (now - stream.heard > silenceMs) abort.abort();
  }
  get active() {
    return this.open.size;
  }
  /** Waits for terminal frames, then closes whatever is left. */
  async finish(graceMs: number) {
    if (this.running.size)
      await Promise.race([
        Promise.allSettled(this.running),
        new Promise((resolve) => setTimeout(resolve, graceMs).unref()),
      ]);
    const unfinished = this.running.size;
    this.closing = true;
    for (const abort of this.open.keys()) abort.abort();
    await Promise.allSettled(this.running);
    return unfinished;
  }
}
