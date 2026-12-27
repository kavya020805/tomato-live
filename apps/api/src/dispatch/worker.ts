import { setTimeout as wait } from 'node:timers/promises';
import type { FastifyBaseLogger } from 'fastify';
import type { Kysely } from 'kysely';
import type { AppConfig } from '../config.ts';
import type { DatabaseTables } from '../db/database.ts';
import { readPressure } from '../surge/evidence.ts';
import { fresh, type Snapshot } from '../surge/policy.ts';
import { closeExpiredSessions } from '../demo/service.ts';
import { processOne } from './process.ts';

const demoSweepMs = 15_000;

export function startWorker(
  db: Kysely<DatabaseTables>,
  config: AppConfig['dispatch'],
  log: FastifyBaseLogger,
) {
  const { concurrency, pollMs, radius } = config;
  const controller = new AbortController();
  const { signal } = controller;
  let snapshot: Snapshot | undefined;
  async function refresh(interval: number) {
    while (!signal.aborted) {
      const started = performance.now();
      try {
        snapshot = fresh(await readPressure(db));
        if (!snapshot) throw new Error('Stale pressure');
        log.info(
          {
            surge: {
              refreshMs: performance.now() - started,
              zones: snapshot.zones.length,
              waiting: snapshot.total_waiting_orders,
              slots: snapshot.unique_available_slots,
              levels: Object.fromEntries(
                Array.from(
                  Map.groupBy(snapshot.zones, (z) => z.level),
                  ([level, zones]) => [level, zones.length],
                ),
              ),
            },
          },
          'Pressure refreshed',
        );
      } catch {
        snapshot = undefined;
        log.warn({ surge: { fallback: 'refresh' } }, 'Pressure unavailable');
      }
      await wait(interval, undefined, { signal }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    }
  }
  // Runs whether or not new sessions are allowed, so switching the feature off
  // never leaves an abandoned order in the queue.
  async function sweepDemos() {
    while (!signal.aborted) {
      try {
        const closed = await closeExpiredSessions(db);
        if (closed) log.info({ demo: { closed } }, 'Demo sessions closed');
      } catch (err) {
        log.warn({ err }, 'Demo session cleanup failed');
      }
      await wait(demoSweepMs, undefined, { signal }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    }
  }
  async function run(lane: number) {
    let delay = pollMs;
    while (!signal.aborted) {
      try {
        const outcome = await processOne(
          db,
          radius,
          config.batching,
          (batching) => log.info({ batching }, 'Batch preview'),
          {
            snapshot: fresh(snapshot),
            observe: (surge) => log.debug({ lane, surge }, 'Dispatch decision'),
          },
        );
        delay = pollMs;
        if (outcome !== 'idle') {
          log.debug({ lane, outcome }, 'Dispatch transaction completed');
          continue;
        }
      } catch (err) {
        delay = Math.min(delay * 2, 5000);
        log.error({ lane, err, retryMs: delay }, 'Dispatch transaction failed');
      }
      try {
        await wait(delay, undefined, { signal });
      } catch (err) {
        if (!signal.aborted) log.error({ err }, 'Dispatch polling failed');
      }
    }
  }
  log.info({ concurrency, pollMs, radius }, 'Dispatch worker started');
  const lanes = Array.from({ length: concurrency }, (_, i) => run(i));
  lanes.push(sweepDemos());
  if (config.surge) lanes.push(refresh(config.surge.refreshMs));
  return {
    async stop() {
      controller.abort();
      await Promise.all(lanes);
      log.info('Dispatch worker drained');
    },
  };
}
