import { setTimeout as delay } from 'node:timers/promises';
import { Client } from 'pg';
import type { FastifyBaseLogger } from 'fastify';

const channel = 'tomato_tracking';
export const trackingListenerName = 'tomato-tracking';

export function startTrackingListener(
  connectionString: string,
  log: FastifyBaseLogger,
  wake: (payload: string) => void,
  ready: () => void,
) {
  const stop = new AbortController();
  const run = (async () => {
    let backoff = 250;
    while (!stop.signal.aborted) {
      let client: Client | undefined;
      const disconnected = Promise.withResolvers<void>();
      const done = () => disconnected.resolve();
      stop.signal.addEventListener('abort', done, { once: true });
      try {
        client = new Client({
          connectionString,
          application_name: trackingListenerName,
          connectionTimeoutMillis: 2_000,
          statement_timeout: 2_000,
          query_timeout: 3_000,
          keepAlive: true,
          keepAliveInitialDelayMillis: 10_000,
        });
        client.on('error', done);
        client.once('end', done);
        client.on('notification', ({ channel: source, payload }) => {
          if (!stop.signal.aborted && source === channel && payload)
            wake(payload);
        });
        await client.connect();
        if (!stop.signal.aborted) {
          await client.query('LISTEN tomato_tracking');
          if (!stop.signal.aborted) {
            backoff = 250;
            ready();
            await disconnected.promise;
          }
        }
      } catch {
        // The connection is discarded before scheduling a replacement.
      } finally {
        stop.signal.removeEventListener('abort', done);
        await client?.end().catch(() => undefined);
      }
      if (stop.signal.aborted) break;
      log.warn('Tracking listener disconnected. Reconnecting.');
      await delay(backoff * (0.5 + Math.random() / 2), undefined, {
        signal: stop.signal,
        ref: false,
      }).catch(() => undefined);
      backoff = Math.min(10_000, backoff * 2);
    }
  })();

  return async () => {
    stop.abort();
    await run;
  };
}
