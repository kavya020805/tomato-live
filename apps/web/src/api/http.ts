/** Where a failure came from. `status` is 0 if no response arrived at all. */
export class ApiError extends Error {
  override readonly name = 'ApiError';
  readonly status: number;
  readonly code: string;
  readonly requestId: string | null;
  /** Seconds the server asked to wait, if it did. */
  readonly retryAfter: number | null;

  constructor(
    status: number,
    code: string,
    message: string,
    more: { requestId?: string | null; retryAfter?: number | null } = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.requestId = more.requestId ?? null;
    this.retryAfter = more.retryAfter ?? null;
  }
}

export type Call = {
  method?: 'GET' | 'POST';
  token?: string | undefined;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal | undefined;
  /** Set for writes the server deduplicates. Reads always are. */
  repeatable?: boolean;
};

const attempts = 3;
const timeoutMs = 15_000;
const temporary = new Set([0, 502, 503, 504]);

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null
    ? (value as Record<string, unknown>)
    : null;

const text = (value: unknown) => (typeof value === 'string' ? value : null);

function secondsOf(header: string | null): number | null {
  return header && /^\d{1,6}$/.test(header) ? Number(header) : null;
}

/** Reads the error envelope, and survives a proxy that answers with HTML. */
export async function errorFrom(response: Response): Promise<ApiError> {
  const body = record(await response.json().catch(() => null));
  const error = record(body?.['error']);
  return new ApiError(
    response.status,
    text(error?.['code']) ?? 'UNEXPECTED_RESPONSE',
    text(error?.['message']) ?? `The server answered ${response.status}.`,
    {
      requestId:
        text(error?.['request_id']) ?? response.headers.get('x-request-id'),
      retryAfter: secondsOf(response.headers.get('retry-after')),
    },
  );
}

export const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason as Error);
    const stop = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    signal?.addEventListener('abort', stop, { once: true });
  });

async function once(path: string, call: Call): Promise<unknown> {
  const { method = 'GET', token, body, headers, signal } = call;
  const limits = [AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])];
  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers: {
        accept: 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: 'no-store',
      credentials: 'omit',
      signal: AbortSignal.any(limits),
    });
  } catch {
    // The caller cancelled, which is not a failure worth showing.
    signal?.throwIfAborted();
    throw new ApiError(0, 'NETWORK', 'The server could not be reached.');
  }
  if (!response.ok) throw await errorFrom(response);
  try {
    const value: unknown = await response.json();
    // It may have arrived just before the caller moved on.
    signal?.throwIfAborted();
    if (record(value)) return value;
  } catch {
    signal?.throwIfAborted();
  }
  throw new ApiError(
    response.status,
    'UNEXPECTED_RESPONSE',
    'The server sent something this client cannot read.',
  );
}

/**
 * One API call. Reads and deduplicated writes get two more tries after a
 * temporary failure. A rate limit is never retried here: waiting is up to the
 * person, who is told for how long.
 */
export async function request<T>(path: string, call: Call = {}): Promise<T> {
  const repeatable = call.repeatable ?? (call.method ?? 'GET') === 'GET';
  for (let attempt = 1; ; attempt += 1) {
    try {
      return (await once(path, call)) as T;
    } catch (error) {
      if (
        !(error instanceof ApiError) ||
        !repeatable ||
        attempt === attempts ||
        !temporary.has(error.status) ||
        (error.retryAfter ?? 0) > 2
      )
        throw error;
      const pause = Math.max(
        (error.retryAfter ?? 0) * 1000,
        250 * 3 ** (attempt - 1),
      );
      await wait(pause, call.signal);
    }
  }
}
