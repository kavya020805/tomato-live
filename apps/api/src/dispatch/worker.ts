import { setTimeout as wait } from 'node:timers/promises';
import type { FastifyBaseLogger } from 'fastify';
import type { Kysely } from 'kysely';
import type { AppConfig } from '../config.ts';
import type { DatabaseTables } from '../db/database.ts';
import { processOne } from './process.ts';

export function startWorker(
  db: Kysely<DatabaseTables>,
  config: AppConfig['dispatch'],
  log: FastifyBaseLogger,
) {
  const { concurrency, pollMs, radius } = config;
  const controller = new AbortController();
  const { signal } = controller;
  async function run(lane: number) {
    let delay = pollMs;
    while (!signal.aborted) {
      try {
        const outcome = await processOne(
          db,
          radius,
          config.batching,
          (batching) => log.info({ batching }, 'Batch preview'),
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
  return {
    async stop() {
      controller.abort();
      await Promise.all(lanes);
      log.info('Dispatch worker drained');
    },
  };
}
