import { setTimeout as wait } from 'node:timers/promises';
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { AppConfig } from '../config.ts';
import type { DatabaseTables } from '../db/database.ts';
import { sendError } from '../http-errors.ts';
import {
  describe,
  policies,
  policyVersion,
  type PolicyName,
} from './policy.ts';
import { cleanupBatch, consume, removeExpired } from './store.ts';
import { createSubject, normalizeIp } from './subject.ts';

const maxBatches = 20;

declare module 'fastify' {
  interface FastifyInstance {
    limits: ReturnType<typeof createLimiter>;
  }
}

function identify(request: FastifyRequest, kind: 'actor' | 'ip') {
  if (kind === 'actor') {
    if (!request.principal)
      throw new Error('Authentication hook did not set the principal');
    return request.principal.id;
  }
  return clientAddress(request);
}

/** The address behind the trusted proxies, in one spelling per client. */
export function clientAddress(request: FastifyRequest) {
  // A trusted proxy can still relay a malformed forwarded address.
  return (
    normalizeIp(request.ip) ??
    normalizeIp(request.socket.remoteAddress ?? '') ??
    'unknown'
  );
}

export function createLimiter(
  db: Kysely<DatabaseTables>,
  config: Pick<AppConfig, 'rateLimit' | 'jwtSecret'>,
  log: FastifyBaseLogger,
) {
  const { enabled, cleanupMs } = config.rateLimit;
  const subject = createSubject(config.jwtSecret);
  const controller = new AbortController();
  let sweeping: Promise<void> | undefined;

  // One entry per policy, so memory is independent of the number of subjects.
  const empty = () => ({
    allowed: 0,
    rejected: 0,
    unavailable: 0,
    maxRetrySeconds: 0,
    storeMs: 0,
    maxStoreMs: 0,
  });
  let totals: Partial<Record<PolicyName, ReturnType<typeof empty>>> = {};

  function guard(name: PolicyName) {
    if (!enabled) return async () => {};
    const policy = policies[name];
    return async (request: FastifyRequest, reply: FastifyReply) => {
      const key = subject(policy.subject, identify(request, policy.subject));
      const total = (totals[name] ??= empty());
      const started = performance.now();
      let decision: Awaited<ReturnType<typeof consume>>;
      try {
        decision = await consume(db, name, key, policy);
      } catch (err) {
        // No decision exists, so this is never reported as an exhausted limit.
        if (total.unavailable++ === 0)
          log.warn({ err, policy: name }, 'Rate limit store unavailable');
        if (policy.unavailable === 'admit') return;
        return sendError(
          reply.headers({ 'cache-control': 'no-store', 'retry-after': '1' }),
          503,
          'RATE_LIMIT_UNAVAILABLE',
          'Request admission is temporarily unavailable.',
        );
      }
      const elapsed = performance.now() - started;
      total.storeMs += elapsed;
      total.maxStoreMs = Math.max(total.maxStoreMs, elapsed);
      const { allowed, backlogUs } = decision;
      const state = describe(policy, backlogUs, allowed);
      reply.headers({
        'ratelimit-policy': `"${name}";q=${policy.burst};w=${state.windowSeconds}`,
        ratelimit: `"${name}";r=${state.remaining};t=${state.resetSeconds}`,
      });
      if (allowed) {
        total.allowed++;
        return;
      }
      total.rejected++;
      total.maxRetrySeconds = Math.max(
        total.maxRetrySeconds,
        state.retrySeconds,
      );
      return sendError(
        reply.headers({
          'cache-control': 'no-store',
          'retry-after': String(state.retrySeconds),
        }),
        429,
        'RATE_LIMIT_EXCEEDED',
        'Too many requests. Try again later.',
      );
    };
  }

  function report() {
    const current = Object.entries(totals);
    totals = {};
    if (!current.length) return;
    const round = (ms: number) => Number(ms.toFixed(2));
    log.info(
      {
        rateLimit: {
          version: policyVersion,
          policies: Object.fromEntries(
            current.map(([name, { storeMs, maxStoreMs, ...counts }]) => [
              name,
              {
                ...counts,
                meanStoreMs: round(
                  storeMs / Math.max(1, counts.allowed + counts.rejected),
                ),
                maxStoreMs: round(maxStoreMs),
              },
            ]),
          ),
        },
      },
      'Rate limit summary',
    );
  }

  // Returns whether expired rows remain.
  async function sweep() {
    const started = performance.now();
    let removed = 0;
    let more = true;
    for (let i = 0; more && i < maxBatches; i++) {
      const count = await removeExpired(db);
      removed += count;
      more = count === cleanupBatch && !controller.signal.aborted;
    }
    if (removed)
      log.info(
        { rateLimit: { removed, cleanupMs: performance.now() - started } },
        'Rate limit cleanup',
      );
    return more;
  }

  async function run() {
    const { signal } = controller;
    let delay = cleanupMs;
    while (!signal.aborted) {
      await wait(delay, undefined, { signal, ref: false }).catch(
        (error: unknown) => {
          if (!signal.aborted) throw error;
        },
      );
      if (signal.aborted) break;
      report();
      try {
        delay = (await sweep()) ? 1000 : cleanupMs;
      } catch (err) {
        delay = cleanupMs;
        log.warn({ err }, 'Rate limit cleanup failed');
      }
    }
  }

  return {
    enabled,
    guard,
    start() {
      if (enabled) sweeping ??= run();
    },
    async stop() {
      controller.abort();
      await sweeping;
      report();
    },
  };
}
