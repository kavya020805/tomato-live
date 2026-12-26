import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { Socket } from 'node:net';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import type { Client, SlowRequest } from './client.ts';
import type { Clock } from './clock.ts';
import type { Metrics } from './metrics.ts';

export interface ServerResponse {
  api: number;
  ended_ms: number;
  ms: number;
}
/** Container and host clocks agree only roughly. */
const clockToleranceMs = 250;

/**
 * Adds the duration that the API logged for each slow client request. Null
 * means that the API saw nothing slow, so the time was lost outside it.
 */
export function matchSlow(
  requests: SlowRequest[],
  responses: ServerResponse[],
) {
  return requests.map((request) => {
    const ended = request.started_ms + request.ms;
    const found = responses.find(
      ({ api, ended_ms, ms }) =>
        api === request.api &&
        ms <= request.ms + clockToleranceMs &&
        ended_ms >= request.started_ms &&
        ended_ms <= ended + clockToleranceMs,
    );
    return { ...request, server_ms: found?.ms ?? null };
  });
}

/** Stalls worth comparing with slow requests, in milliseconds. */
const stallMs = 100;

/**
 * Explains client-side latency: did this process stall, or did a new
 * connection take long to open? Neither is visible in a request duration.
 */
export function watchProcess(clock: Clock, client: Client, metrics: Metrics) {
  const delay = monitorEventLoopDelay({ resolution: 10 });
  const stalls: { ended_ms: number; ms: number }[] = [];
  const slowConnects: { started_ms: number; ms: number }[] = [];
  delay.enable();
  const onSocket = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    const startedAt = clock.now();
    socket.once('connect', () => {
      // Docker and database sockets are not part of the measured workload.
      if (!client.urls.some((url) => url.endsWith(':' + socket.remotePort)))
        return;
      const ms = clock.now() - startedAt;
      metrics.observe('client.connect', ms);
      if (ms >= stallMs && slowConnects.length < 100)
        slowConnects.push({
          started_ms: Math.round(startedAt),
          ms: Math.round(ms),
        });
    });
  };
  subscribe('net.client.socket', onSocket);
  let max = 0;
  const sample = () => {
    const worst = delay.max / 1e6;
    max = Math.max(max, worst);
    metrics.observe('client.event_loop_window_max', worst);
    if (worst >= stallMs && stalls.length < 100)
      stalls.push({
        ended_ms: Math.round(clock.now()),
        ms: Math.round(worst),
      });
    delay.reset();
  };
  return {
    /** Call regularly. Each call closes one sampling window. */
    sample,
    stop() {
      sample();
      delay.disable();
      unsubscribe('net.client.socket', onSocket);
      return {
        event_loop_max_ms: Number(max.toFixed(1)),
        event_loop_stalls: stalls,
        slow_connections: slowConnects,
      };
    },
  };
}
