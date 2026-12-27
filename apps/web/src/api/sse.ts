import { ApiError, errorFrom, wait } from './http.ts';

export type Frame = { event: string; data: string; id: string | null };

const longestFrame = 256 * 1024;

/**
 * Splits a byte stream into Server-Sent Events. EventSource cannot send an
 * Authorization header, so the page reads the stream with fetch instead.
 */
export class FrameReader {
  readonly #decoder = new TextDecoder();
  #rest = '';

  push(bytes: Uint8Array): Frame[] {
    this.#rest += this.#decoder.decode(bytes, { stream: true });
    if (this.#rest.length > longestFrame)
      throw new ApiError(200, 'UNEXPECTED_RESPONSE', 'The stream is damaged.');
    const frames: Frame[] = [];
    for (;;) {
      const end = /\r?\n\r?\n/.exec(this.#rest);
      if (!end) return frames;
      const frame = parseFrame(this.#rest.slice(0, end.index));
      this.#rest = this.#rest.slice(end.index + end[0].length);
      if (frame) frames.push(frame);
    }
  }
}

function parseFrame(block: string): Frame | null {
  let event = 'message';
  let id: string | null = null;
  const data: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    // A line that starts with a colon is a comment, here the heartbeat.
    if (!line || line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
    else if (field === 'id' && !value.includes('\0')) id = value;
  }
  return data.length ? { event, data: data.join('\n'), id } : null;
}

export type Connection = 'connecting' | 'live' | 'reconnecting' | 'closed';

export type StreamEvent = { event: string; data: Record<string, unknown> };

type Options = {
  path: string;
  token: string;
  signal: AbortSignal;
  onEvent: (event: StreamEvent) => void;
  onConnection: (state: Connection) => void;
  /** Overridden by tests. */
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
  silenceMs?: number;
};

/** Why a stream stopped for good. Every other interruption reconnects. */
export type End =
  | { reason: 'finished' }
  | { reason: 'refused'; error: ApiError }
  | { reason: 'gave_up' };

const attemptsInARow = 8;
const longestPause = 15_000;
const finalEvents = new Set(['completed', 'cancelled']);

/**
 * Follows one stream until its subject is finished. After an interruption it
 * resumes behind the last event it processed, so nothing is missed or doubled.
 */
export async function follow(options: Options): Promise<End> {
  const { path, token, signal, onEvent, onConnection } = options;
  const { pause = wait, silenceMs = 40_000 } = options;
  let cursor: string | null = null;
  let failures = 0;
  onConnection('connecting');
  for (;;) {
    let finished = false;
    let asked = 0;
    const attempt = new AbortController();
    // Heartbeats arrive every 15 seconds, so silence means a dead connection.
    let watchdog = setTimeout(() => attempt.abort(), silenceMs);
    const alive = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => attempt.abort(), silenceMs);
    };
    try {
      const response: Response = await fetch(path, {
        headers: {
          accept: 'text/event-stream',
          authorization: `Bearer ${token}`,
          ...(cursor ? { 'last-event-id': cursor } : {}),
        },
        cache: 'no-store',
        credentials: 'omit',
        signal: AbortSignal.any([signal, attempt.signal]),
      });
      if (!response.ok) throw await errorFrom(response);
      if (
        !response.body ||
        !response.headers.get('content-type')?.startsWith('text/event-stream')
      )
        throw new ApiError(
          200,
          'UNEXPECTED_RESPONSE',
          'The server did not open a stream.',
        );
      const frames = new FrameReader();
      const reader: ReadableStreamDefaultReader<Uint8Array> =
        response.body.getReader();
      while (!finished) {
        const { done, value }: ReadableStreamReadResult<Uint8Array> =
          await reader.read();
        if (done) break;
        alive();
        for (const { event, data, id } of frames.push(value)) {
          const parsed: unknown = JSON.parse(data);
          if (signal.aborted) return { reason: 'finished' };
          if (event === 'stream_closed') {
            const { reason } = parsed as { reason?: string };
            if (reason === 'token_expired' || reason === 'access_revoked')
              return {
                reason: 'refused',
                error: new ApiError(
                  401,
                  'UNAUTHENTICATED',
                  'The session is over.',
                ),
              };
            continue;
          }
          onEvent({ event, data: parsed as Record<string, unknown> });
          if (id) cursor = id;
          failures = 0;
          if (event === 'snapshot') onConnection('live');
          const status = (parsed as { status?: string }).status;
          if (
            finalEvents.has(event) ||
            (event === 'snapshot' &&
              (status === 'DELIVERED' || status === 'CANCELLED'))
          )
            finished = true;
        }
      }
      if (finished) {
        await reader.cancel().catch(() => undefined);
        onConnection('closed');
        return { reason: 'finished' };
      }
    } catch (error) {
      if (signal.aborted) return { reason: 'finished' };
      if (error instanceof ApiError) {
        asked = (error.retryAfter ?? 0) * 1000;
        if (error.status === 400 && cursor) {
          // The place in the stream is no longer known. Start from a snapshot.
          cursor = null;
        } else if (
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 429
        ) {
          onConnection('closed');
          return { reason: 'refused', error };
        }
      }
    } finally {
      clearTimeout(watchdog);
      attempt.abort();
    }
    failures += 1;
    if (failures > attemptsInARow) {
      onConnection('closed');
      return { reason: 'gave_up' };
    }
    onConnection('reconnecting');
    const backoff = Math.min(1000 * 2 ** (failures - 1), longestPause);
    try {
      await pause(
        Math.max(asked, backoff * (0.75 + Math.random() * 0.5)),
        signal,
      );
    } catch {
      return { reason: 'finished' };
    }
  }
}
