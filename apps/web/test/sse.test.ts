import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  follow,
  FrameReader,
  type Connection,
  type StreamEvent,
} from '../src/api/sse.ts';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('the frame reader', () => {
  it('joins frames and characters that arrive in pieces', () => {
    const reader = new FrameReader();
    const all = bytes(
      'retry: 3000\n\n: heartbeat\n\nid: 7\nevent: status\ndata: {"a":"घर"}\n\ndata: 1\r\ndata: 2\r\n\r\n',
    );
    const frames = [...all].flatMap((byte) => reader.push(Uint8Array.of(byte)));
    expect(frames).toEqual([
      { event: 'status', data: '{"a":"घर"}', id: '7' },
      { event: 'message', data: '1\n2', id: null },
    ]);
  });

  it('gives up on a frame that never ends', () => {
    const reader = new FrameReader();
    expect(() => reader.push(bytes('x'.repeat(300_000)))).toThrow('damaged');
  });
});

const frame = (event: string, data: object, id?: string) =>
  `${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
const stream = (...frames: string[]) =>
  new Response(frames.join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });
const refused = (status: number, headers = {}) =>
  new Response(JSON.stringify({ error: { code: 'NO', message: 'No.' } }), {
    status,
    headers,
  });

function run(...answers: (Response | Error)[]) {
  const calls: Record<string, string>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      expect(url).toBe('/api/orders/o/track');
      calls.push(init.headers as Record<string, string>);
      const next = answers.shift() ?? new Error('gone');
      return next instanceof Error
        ? Promise.reject(next)
        : Promise.resolve(next);
    }),
  );
  const events: StreamEvent[] = [];
  const states: Connection[] = [];
  const pauses: number[] = [];
  const abort = new AbortController();
  const end = follow({
    path: '/api/orders/o/track',
    token: 'secret',
    signal: abort.signal,
    onEvent: (event) => events.push(event),
    onConnection: (state) => states.push(state),
    pause: (ms) => {
      pauses.push(ms);
      return Promise.resolve();
    },
  });
  return { end, calls, events, states, pauses, abort };
}

afterEach(() => vi.unstubAllGlobals());

describe('following an order', () => {
  it('sends the token in a header and resumes behind the last event', async () => {
    const { end, calls, events, states } = run(
      stream(
        frame('snapshot', { status: 'READY' }, 'c1'),
        frame('eta', {}),
        frame('assignment', {}, 'c2'),
      ),
      stream(frame('completed', { status: 'DELIVERED' }, 'c3')),
    );
    expect(await end).toEqual({ reason: 'finished' });
    expect(calls.map((h) => h['last-event-id'])).toEqual([undefined, 'c2']);
    expect(calls[0]!['authorization']).toBe('Bearer secret');
    expect(events.map(({ event }) => event)).toEqual([
      'snapshot',
      'eta',
      'assignment',
      'completed',
    ]);
    expect(states).toEqual(['connecting', 'live', 'reconnecting', 'closed']);
  });

  it.each(['DELIVERED', 'CANCELLED'])(
    'never reconnects after a %s snapshot',
    async (status) => {
      const { end, calls } = run(stream(frame('snapshot', { status }, 'c')));
      expect(await end).toEqual({ reason: 'finished' });
      expect(calls).toHaveLength(1);
    },
  );

  it('stops when the session is over', async () => {
    const closed = run(
      stream(frame('stream_closed', { reason: 'token_expired' })),
    );
    expect(await closed.end).toMatchObject({
      reason: 'refused',
      error: { status: 401 },
    });
    const denied = run(refused(404));
    expect(await denied.end).toMatchObject({
      reason: 'refused',
      error: { status: 404 },
    });
    expect(denied.calls).toHaveLength(1);
  });

  it('starts over from a snapshot when its place is unknown', async () => {
    const { end, calls } = run(
      stream(frame('snapshot', { status: 'READY' }, 'old')),
      refused(400),
      stream(frame('snapshot', { status: 'DELIVERED' }, 'new')),
    );
    await end;
    expect(calls.map((h) => h['last-event-id'])).toEqual([
      undefined,
      'old',
      undefined,
    ]);
  });

  it('waits as long as the server asks and gives up eventually', async () => {
    const { end, calls, pauses, states } = run(
      refused(429, { 'retry-after': '20' }),
    );
    expect(await end).toEqual({ reason: 'gave_up' });
    expect(calls).toHaveLength(9);
    expect(pauses[0]).toBe(20_000);
    expect(Math.max(...pauses.slice(1))).toBeLessThanOrEqual(15_000 * 1.25);
    expect(states.at(-1)).toBe('closed');
  });

  it('ends silently when the page moves on', async () => {
    const { end, abort, states } = run(new Error('net'));
    abort.abort();
    expect(await end).toEqual({ reason: 'finished' });
    expect(states).not.toContain('closed');
  });
});
