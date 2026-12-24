import type { FastifyBaseLogger, FastifyReply } from 'fastify';
import type { Kysely } from 'kysely';
import type { AppConfig } from '../config.ts';
import type { DatabaseTables } from '../db/database.ts';
import { etaChanged, type DeliveryEta } from '../eta/estimate.ts';
import { sendError } from '../http-errors.ts';
import { unauthorized } from '../identity/auth.ts';
import {
  changeFrames,
  etaFrame,
  lifecycleFrame,
  snapshotFrame,
  streamClosed,
  type parseCursor,
} from './events.ts';
import { startTrackingListener } from './listener.ts';
import {
  readTrackingStates,
  terminal,
  trackingEta,
  type TrackingKey,
  type TrackingState,
} from './state.ts';

const batchSize = 64;
const coalesceMs = 25;
const reconcileMs = 10_000;
const authorizationWindowMs = 20_000;
const sweepMs = 250;
const admissionMs = 5_000;
const wakePattern =
  /^(order|rider|actor):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;

interface Subscriber {
  reply: FastifyReply;
  cursor: ReturnType<typeof parseCursor>;
  expiresAt: number;
  admitBy: number;
  admitted: () => void;
  opened: boolean;
  closed: boolean;
}

interface Group extends TrackingKey {
  key: string;
  streams: Set<Subscriber>;
  state?: TrackingState;
  publishedEta?: DeliveryEta;
  invalidation: number;
  refreshAt: number;
  authorizedUntil: number;
}

function unavailable(reply: FastifyReply) {
  sendError(
    reply,
    503,
    'TRACKING_UNAVAILABLE',
    'Tracking is temporarily unavailable.',
  );
}

export class TrackingGateway {
  private readonly groups = new Map<string, Group>();
  private readonly actorCounts = new Map<string, number>();
  private readonly dirty = new Set<Group>();
  private total = 0;
  private closing = false;
  private riderWake = 0;
  private timer: NodeJS.Timeout | undefined;
  private sweep: NodeJS.Timeout | undefined;
  private reading: Promise<void> | undefined;
  private stopListener?: () => Promise<void>;
  private heartbeatAt = 0;
  private reconcileAt = 0;

  private readonly db: Kysely<DatabaseTables>;
  private readonly config: AppConfig['tracking'];
  private readonly log: FastifyBaseLogger;

  constructor(
    db: Kysely<DatabaseTables>,
    config: AppConfig['tracking'],
    log: FastifyBaseLogger,
  ) {
    this.db = db;
    this.config = config;
    this.log = log;
  }

  subscribe(
    reply: FastifyReply,
    key: TrackingKey,
    expiresAt: number,
    cursor: Subscriber['cursor'],
  ) {
    if (this.closing) return unavailable(reply);
    if (reply.raw.destroyed) return;
    const count = this.actorCounts.get(key.actorId) ?? 0;
    if (
      this.total >= this.config.maxStreams ||
      count >= this.config.maxStreamsPerActor
    ) {
      reply.header('retry-after', '5');
      sendError(
        reply,
        429,
        'TRACKING_STREAM_LIMIT',
        'Too many tracking streams. Try again shortly.',
      );
      return;
    }

    const groupKey = `${key.orderId}:${key.actorId}`;
    let group = this.groups.get(groupKey);
    if (!group) {
      group = {
        ...key,
        key: groupKey,
        streams: new Set(),
        invalidation: 0,
        refreshAt: Infinity,
        authorizedUntil: 0,
      };
      this.groups.set(groupKey, group);
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    const stream = {
      reply,
      cursor,
      expiresAt,
      admitBy: performance.now() + admissionMs,
      admitted: resolve,
      opened: false,
      closed: false,
    };
    const registered = group;
    reply.raw.once('close', () => this.remove(registered, stream));
    reply.raw.once('error', () => {
      this.remove(registered, stream);
      reply.raw.destroy();
    });
    group.streams.add(stream);
    this.total++;
    this.actorCounts.set(key.actorId, count + 1);

    this.stopListener ??= startTrackingListener(
      this.config.listenerUrl,
      this.log,
      (payload) => this.wake(payload),
      () => this.reconcile(true),
    );
    if (!this.sweep) {
      this.heartbeatAt = performance.now() + this.config.heartbeatMs;
      this.reconcileAt = performance.now() + reconcileMs;
      this.sweep = setInterval(() => this.tick(), sweepMs);
      this.sweep.unref();
    }
    this.dirty.add(group);
    this.schedule();
    return promise;
  }

  private remove(group: Group, stream: Subscriber) {
    if (stream.closed) return;
    stream.closed = true;
    stream.admitted();
    group.streams.delete(stream);
    this.total--;
    const count = this.actorCounts.get(group.actorId)!;
    if (count === 1) this.actorCounts.delete(group.actorId);
    else this.actorCounts.set(group.actorId, count - 1);
    if (!group.streams.size) {
      this.groups.delete(group.key);
      this.dirty.delete(group);
    }
    if (!this.total) {
      clearInterval(this.sweep);
      this.sweep = undefined;
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private finish(group: Group, stream: Subscriber, reason?: string) {
    if (stream.closed) return;
    this.remove(group, stream);
    if (stream.reply.raw.destroyed) return;
    if (stream.opened)
      stream.reply.raw.end(reason ? streamClosed(reason) : undefined);
    else if (reason === 'token_expired' || reason === 'access_revoked')
      unauthorized(stream.reply);
    else if (reason === 'order_unavailable')
      sendError(stream.reply, 404, 'ORDER_NOT_FOUND', 'Order not found.');
    else unavailable(stream.reply);
  }

  private write(group: Group, stream: Subscriber, frame: string) {
    if (stream.closed) return false;
    if (Date.now() >= stream.expiresAt) {
      this.finish(group, stream, 'token_expired');
      return false;
    }
    if (stream.reply.raw.write(frame)) return true;

    // Drop the socket at the first high-water mark. The last event parsed by
    // the browser is its resume point. No application-level write queue.
    this.remove(group, stream);
    stream.reply.raw.destroy();
    return false;
  }

  private open(
    group: Group,
    stream: Subscriber,
    state: TrackingState,
    eta: DeliveryEta,
  ) {
    if (Date.now() >= stream.expiresAt)
      return this.finish(group, stream, 'token_expired');
    const { reply, cursor } = stream;
    reply.hijack();
    stream.opened = true;
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      'x-accel-buffering': 'no',
    });
    stream.admitted();
    if (!this.write(group, stream, 'retry: 3000\n\n')) return;
    if (cursor?.orderId === group.orderId && cursor.sequence <= state.version) {
      for (const entry of state.history) {
        if (
          entry.sequence > cursor.sequence &&
          !this.write(group, stream, lifecycleFrame(group.orderId, entry, eta))
        )
          return;
      }
    }
    this.write(group, stream, snapshotFrame(group.orderId, state, eta));
    if (!stream.closed && terminal(state.status)) this.finish(group, stream);
  }

  private wake(payload: string) {
    const match = wakePattern.exec(payload);
    if (!match) return;
    const [, category, id] = match;
    if (category === 'rider') this.riderWake++;
    for (const group of this.groups.values()) {
      if (
        (category === 'order' && group.orderId === id) ||
        category === 'actor'
      ) {
        group.invalidation++;
        this.dirty.add(group);
      } else if (category === 'rider' && group.state?.rider_id === id) {
        this.dirty.add(group);
      }
    }
    this.schedule();
  }

  private reconcile(invalidate = false) {
    for (const group of this.groups.values()) {
      if (invalidate) group.invalidation++;
      this.dirty.add(group);
    }
    this.schedule();
  }

  private tick() {
    const now = performance.now();
    const heartbeat = this.heartbeatAt <= now;
    if (heartbeat) this.heartbeatAt = now + this.config.heartbeatMs;
    if (this.reconcileAt <= now) {
      this.reconcileAt = now + reconcileMs;
      this.reconcile();
    }
    const wall = Date.now();
    for (const group of this.groups.values()) {
      if (group.refreshAt <= now) {
        group.refreshAt = Infinity;
        this.dirty.add(group);
      }
      for (const stream of group.streams) {
        if (wall >= stream.expiresAt)
          this.finish(group, stream, 'token_expired');
        else if (!stream.opened && now >= stream.admitBy)
          this.finish(group, stream, 'unavailable');
        else if (stream.opened && now >= group.authorizedUntil)
          this.finish(group, stream, 'unavailable');
        else if (stream.opened && heartbeat)
          this.write(group, stream, ': heartbeat\n\n');
      }
    }
    this.schedule();
  }

  private schedule() {
    if (this.closing || this.timer || this.reading || !this.dirty.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.reading = this.refresh().finally(() => {
        this.reading = undefined;
        this.schedule();
      });
    }, coalesceMs);
    this.timer.unref();
  }

  private async refresh() {
    const batch = [];
    for (const group of this.dirty) {
      this.dirty.delete(group);
      batch.push({
        group,
        invalidation: group.invalidation,
        streams: [...group.streams],
      });
      if (batch.length === batchSize) break;
    }
    const readStarted = performance.now();
    const riderWake = this.riderWake;
    try {
      const rows = await readTrackingStates(
        this.db,
        batch.map(({ group }) => group),
      );
      for (const [i, { group, invalidation, streams }] of batch.entries()) {
        if (
          !group.streams.size ||
          this.closing ||
          group.invalidation !== invalidation
        )
          continue;
        const row = rows[i]!;
        if (!row.state) {
          for (const stream of streams) {
            this.finish(
              group,
              stream,
              row.active ? 'order_unavailable' : 'access_revoked',
            );
          }
          continue;
        }
        const state = row.state;
        if (
          state.fresh_for_ms !== null &&
          readStarted + state.fresh_for_ms <= performance.now()
        ) {
          state.location = null;
          state.location_revision = null;
          state.eta_evidence.gps = 'OFFLINE';
        }
        const previous = group.state;
        group.state = state;
        group.authorizedUntil = readStarted + authorizationWindowMs;
        // The first snapshot may discover a rider whose wake-up arrived while
        // no local watch knew that rider's identity yet.
        if (
          state.rider_id &&
          previous?.rider_id !== state.rider_id &&
          riderWake !== this.riderWake
        )
          this.dirty.add(group);
        group.refreshAt =
          state.fresh_for_ms === null
            ? Infinity
            : readStarted + state.fresh_for_ms;

        const eta = trackingEta(state);
        const ended = terminal(state.status);
        const frames: string[] = [];
        if (previous) {
          for (const entry of state.history) {
            if (entry.sequence > previous.version)
              frames.push(lifecycleFrame(group.orderId, entry, eta));
          }
          if (!ended) {
            frames.push(...changeFrames(group.orderId, previous, state));
            if (
              group.publishedEta &&
              (etaChanged(group.publishedEta, eta) ||
                (eta.shared_delivery &&
                  previous.eta_evidence.route?.version !==
                    state.eta_evidence.route?.version &&
                  group.publishedEta.remaining_seconds !==
                    eta.remaining_seconds))
            ) {
              frames.push(etaFrame(group.orderId, eta));
              group.publishedEta = eta;
            }
          }
        }
        group.publishedEta ??= eta;
        for (const stream of streams) {
          if (stream.closed) continue;
          if (!stream.opened) {
            this.open(group, stream, state, eta);
            continue;
          }
          for (const frame of frames) {
            if (!this.write(group, stream, frame)) break;
          }
          if (ended) this.finish(group, stream);
        }
      }
    } catch {
      if (this.closing) return;
      this.log.warn('Tracking state refresh failed. Closing affected streams.');
      for (const { group, streams } of batch)
        for (const stream of streams) this.finish(group, stream, 'unavailable');
    }
  }

  async stop() {
    this.closing = true;
    clearInterval(this.sweep);
    clearTimeout(this.timer);
    const stopListener = this.stopListener?.();
    for (const group of this.groups.values())
      for (const stream of group.streams)
        this.finish(group, stream, 'shutdown');
    await Promise.all([stopListener, this.reading]);
  }
}
