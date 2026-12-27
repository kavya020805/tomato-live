import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOrder } from '../src/api/endpoints.ts';
import { ApiError, request } from '../src/api/http.ts';

type Answer = Response | Error;
const answers = (...list: Answer[]) => {
  const mock = vi.fn((_: string, init?: RequestInit) => {
    if (init?.signal?.aborted)
      return Promise.reject(init.signal.reason as Error);
    const next = list.shift()!;
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  });
  vi.stubGlobal('fetch', mock);
  return mock;
};
const json = (body: unknown, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const refused = (status: number, code: string, headers = {}) =>
  json({ error: { code, message: 'No.', request_id: 'r-1' } }, status, headers);

const failure = async (call: Promise<unknown>) => {
  const error: unknown = await call.catch((cause: unknown) => cause);
  if (!(error instanceof ApiError)) throw new Error('Expected an ApiError');
  return error;
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the API client', () => {
  it('reads the error envelope with its request and pause', async () => {
    answers(refused(429, 'RATE_LIMITED', { 'retry-after': '7' }));
    expect(await failure(request('/api/x'))).toMatchObject({
      status: 429,
      code: 'RATE_LIMITED',
      message: 'No.',
      requestId: 'r-1',
      retryAfter: 7,
    });
  });

  it('survives a proxy that answers without the envelope', async () => {
    answers(new Response('<html>', { status: 500 }));
    expect(await failure(request('/api/x'))).toMatchObject({
      status: 500,
      code: 'UNEXPECTED_RESPONSE',
    });
    answers(new Response('<html>', { status: 200 }));
    expect(await failure(request('/api/x'))).toMatchObject({
      code: 'UNEXPECTED_RESPONSE',
    });
  });

  it('repeats a read twice at most after temporary failures', async () => {
    vi.useFakeTimers();
    const good = answers(
      new Error('net'),
      refused(503, 'BUSY'),
      json({ a: 1 }),
    );
    const call = request('/api/x');
    await vi.runAllTimersAsync();
    expect(await call).toEqual({ a: 1 });
    expect(good).toHaveBeenCalledTimes(3);

    const bad = answers(new Error(), new Error(), new Error(), json({}));
    const failed = failure(request('/api/x'));
    await vi.runAllTimersAsync();
    expect(await failed).toMatchObject({ status: 0, code: 'NETWORK' });
    expect(bad).toHaveBeenCalledTimes(3);
  });

  it('never repeats refusals, rate limits or ordinary writes', async () => {
    for (const status of [400, 401, 403, 404, 409, 429]) {
      const mock = answers(refused(status, 'NO'));
      await failure(request('/api/x'));
      expect(mock).toHaveBeenCalledTimes(1);
    }
    const write = answers(new Error('net'));
    await failure(request('/api/x', { method: 'POST', body: {} }));
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('keeps one idempotency key across the attempts of a checkout', async () => {
    vi.useFakeTimers();
    const mock = answers(new Error('lost'), json({ id: 'o' }));
    const call = createOrder('token', 'key-1', {
      restaurant_id: 'r',
      items: [],
    });
    await vi.runAllTimersAsync();
    await call;
    const headers = mock.mock.calls.map(
      ([, init]) => init!.headers as Record<string, string>,
    );
    expect(headers.map((h) => h['idempotency-key'])).toEqual([
      'key-1',
      'key-1',
    ]);
    expect(headers[0]!['authorization']).toBe('Bearer token');
    expect(mock.mock.calls[0]![0]).toBe('/api/orders');
  });

  it('passes a cancellation on instead of reporting a failure', async () => {
    const abort = new AbortController();
    abort.abort();
    answers(json({}));
    const error: unknown = await request('/api/x', {
      signal: abort.signal,
    }).catch((cause: unknown) => cause);
    expect(error).not.toBeInstanceOf(ApiError);
  });
});
