import { Stopped, limiter, type Clock } from './clock.ts';
import type { Metrics } from './metrics.ts';
import { assertTarget, rejectRedirect } from './safety.ts';

export type Outcome =
  'ok' | 'expected' | 'rate_limited' | 'transient' | 'unexpected';

/** Statuses the caller names in advance are expected. Nothing else is. */
export function classify(
  status: number,
  code: string | undefined,
  expected: readonly string[] = [],
): Outcome {
  if (status >= 200 && status < 300) return 'ok';
  if (code !== undefined && expected.includes(code)) return 'expected';
  if (status === 429) return 'rate_limited';
  if ([500, 502, 503, 504].includes(status)) return 'transient';
  return 'unexpected';
}

export const slowRequestMs = 500;
export interface SlowRequest {
  operation: string;
  started_ms: number;
  ms: number;
  /** One-based API instance. */
  api: number;
}
export const maxAttempts = 4;
/** Milliseconds before the next attempt, or undefined to give up. */
export function retryDelay(
  outcome: Outcome | 'transport',
  attempt: number,
  retryAfterSeconds?: number,
) {
  if (attempt >= maxAttempts) return;
  if (outcome === 'rate_limited' || outcome === 'transient')
    return retryAfterSeconds && retryAfterSeconds > 0
      ? Math.min(60, retryAfterSeconds) * 1000
      : 250 * 2 ** (attempt - 1);
  if (outcome === 'transport') return 250 * 2 ** (attempt - 1);
}

/** Carries no response body, path identifier or credential. */
export class HttpFailure extends Error {
  readonly operation: string;
  readonly status: number;
  readonly code: string | undefined;
  constructor(operation: string, status: number, code?: string) {
    super(
      `${operation} returned ${status || 'no response'}${code ? ` ${code}` : ''}`,
    );
    this.operation = operation;
    this.status = status;
    this.code = code;
  }
}

export interface Reply<T> {
  status: number;
  code: string | undefined;
  body: T;
  outcome: 'ok' | 'expected';
  attempts: number;
  /** Run clock, immediately before the final attempt. */
  startedAt: number;
  finishedAt: number;
  retryAfter: number;
}
export interface RequestOptions {
  token?: string;
  json?: unknown;
  /** Exact bytes to send. Payment signatures cover these. */
  raw?: Buffer<ArrayBuffer>;
  headers?: Record<string, string>;
  /** Error codes that are a legitimate result of this call. */
  expected?: readonly string[];
  /** Codes that mean an earlier attempt already succeeded. */
  settled?: readonly string[];
  api?: number;
  /** An intentional repeat or probe is counted separately. */
  intentional?: boolean;
}

export class Client {
  readonly urls: string[];
  private readonly metrics: Metrics;
  private readonly clock: Clock;
  private readonly gate;
  private readonly send: typeof fetch;
  private turn = 0;
  /** Outliers with their time, to compare with server and host evidence. */
  readonly slow: SlowRequest[] = [];

  constructor(
    urls: string[],
    metrics: Metrics,
    clock: Clock,
    concurrency: number,
    send: typeof fetch = fetch,
  ) {
    for (const url of urls) assertTarget(url);
    this.urls = urls;
    this.metrics = metrics;
    this.clock = clock;
    this.gate = limiter(concurrency);
    this.send = send;
  }

  get peak() {
    return this.gate.peak;
  }

  /** Requests rotate over the API instances, as behind a load balancer. */
  url(path: string, api = this.turn++) {
    return assertTarget(new URL(path, this.urls[api % this.urls.length]));
  }

  get<T>(operation: string, path: string, options: RequestOptions = {}) {
    return this.request<T>('GET', operation, path, options);
  }
  post<T>(operation: string, path: string, options: RequestOptions = {}) {
    return this.request<T>('POST', operation, path, options);
  }

  private async request<T>(
    method: string,
    operation: string,
    path: string,
    options: RequestOptions,
  ): Promise<Reply<T>> {
    const body =
      options.raw ??
      (options.json === undefined ? undefined : JSON.stringify(options.json));
    const kind = options.intentional ? 'intentional.' : '';
    // A retry goes to the next instance, as it would behind a load balancer.
    const first = options.api ?? this.turn++;
    for (let attempt = 1; ; attempt++) {
      this.clock.check();
      const queuedAt = this.clock.now();
      const result = await this.gate.run(async () => {
        this.clock.check();
        const startedAt = this.clock.now();
        this.metrics.observe('client.queue', startedAt - queuedAt);
        try {
          const response = await this.send(
            this.url(path, first + attempt - 1),
            {
              method,
              redirect: 'manual',
              signal: AbortSignal.timeout(10_000),
              headers: {
                ...(options.token
                  ? { authorization: 'Bearer ' + options.token }
                  : {}),
                ...(body === undefined
                  ? {}
                  : { 'content-type': 'application/json' }),
                ...options.headers,
              },
              ...(body === undefined ? {} : { body }),
            },
          );
          rejectRedirect(response.status, response.headers.get('location'));
          const payload = (await response.json()) as T & {
            error?: { code?: string };
          };
          return {
            startedAt,
            finishedAt: this.clock.now(),
            status: response.status,
            retryAfter: Number(response.headers.get('retry-after') ?? 0),
            payload,
          };
        } catch (error) {
          // DOMException covers the timeout, TypeError the network. Anything
          // else, including an unsafe redirect, must stop the run.
          if (
            error instanceof TypeError ||
            error instanceof SyntaxError ||
            error instanceof DOMException
          )
            return undefined;
          throw error;
        }
      });
      if (!result) {
        this.metrics.count(`http.${operation}.transport`);
        const delay = retryDelay('transport', attempt);
        if (delay === undefined) throw new HttpFailure(operation, 0);
        await this.clock.after(delay);
        continue;
      }
      const { startedAt, finishedAt, status, retryAfter, payload } = result;
      const code = payload?.error?.code;
      const settled =
        attempt > 1 && code !== undefined && options.settled?.includes(code);
      const outcome = settled
        ? 'expected'
        : classify(status, code, options.expected);
      this.metrics.count(`http.${operation}.${kind}${outcome}`);
      this.metrics.observe(`http.${operation}`, finishedAt - startedAt);
      if (finishedAt - startedAt >= slowRequestMs && this.slow.length < 200)
        this.slow.push({
          operation,
          started_ms: Math.round(startedAt),
          ms: Math.round(finishedAt - startedAt),
          api: ((first + attempt - 1) % this.urls.length) + 1,
        });
      if (outcome === 'ok' || outcome === 'expected')
        return {
          status,
          code,
          body: payload,
          outcome,
          attempts: attempt,
          startedAt,
          finishedAt,
          retryAfter,
        };
      const delay = retryDelay(outcome, attempt, retryAfter);
      if (delay === undefined) throw new HttpFailure(operation, status, code);
      await this.clock.after(delay);
    }
  }
}

export function ignoreStopped(error: unknown) {
  if (!(error instanceof Stopped)) throw error;
}
