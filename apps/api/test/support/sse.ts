export interface SseFrame {
  event: string;
  id?: string;
  data: Record<string, unknown>;
}

export const trackingPath = (id: string) => `/api/orders/${id}/track`;

/** Feed decoded text in any chunking. Returns the frames it completed. */
export function frameParser(limit = 256 * 1024) {
  let buffered = '';
  return (chunk: string): SseFrame[] => {
    buffered += chunk;
    const frames: SseFrame[] = [];
    for (;;) {
      const split = buffered.indexOf('\n\n');
      if (split === -1) break;
      const lines = buffered.slice(0, split).split('\n');
      buffered = buffered.slice(split + 2);
      if (lines[0] === ': heartbeat') {
        frames.push({ event: 'heartbeat', data: {} });
        continue;
      }
      const field = (name: string) =>
        lines
          .find((line) => line.startsWith(name + ': '))
          ?.slice(name.length + 2);
      const event = field('event'),
        data = field('data'),
        id = field('id');
      if (event && data)
        frames.push({ event, ...(id ? { id } : {}), data: JSON.parse(data) });
    }
    if (buffered.length > limit)
      throw new Error('Tracking frame buffer exceeded');
    return frames;
  };
}

export async function openTracking(
  base: string,
  id: string,
  token: string,
  last?: string,
) {
  const abort = new AbortController();
  const response = await fetch(base + trackingPath(id), {
    headers: {
      authorization: `Bearer ${token}`,
      ...(last ? { 'last-event-id': last } : {}),
    },
    signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]),
    redirect: 'error',
  });
  if (
    !response.ok ||
    !response.body ||
    !response.headers.get('content-type')?.startsWith('text/event-stream')
  ) {
    await response.body?.cancel();
    throw new Error(`Expected tracking stream, got HTTP ${response.status}`);
  }
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const parse = frameParser();
  const ready: SseFrame[] = [];
  async function next(timeoutMs = 8_000): Promise<SseFrame | null> {
    const timeout = setTimeout(
      () => abort.abort(new Error('Tracking frame deadline elapsed')),
      timeoutMs,
    );
    try {
      for (;;) {
        const frame = ready.shift();
        if (frame) return frame;
        const chunk = await reader.read();
        if (chunk.done) return null;
        ready.push(...parse(chunk.value));
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  return { response, next, close: () => abort.abort() };
}
