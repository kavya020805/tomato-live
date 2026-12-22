export interface SseFrame {
  event: string;
  id?: string;
  data: Record<string, unknown>;
}

export const trackingPath = (id: string) => `/api/orders/${id}/track`;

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
  let buffered = '';
  async function next(timeoutMs = 8_000): Promise<SseFrame | null> {
    const timeout = setTimeout(
      () => abort.abort(new Error('Tracking frame deadline elapsed')),
      timeoutMs,
    );
    try {
      for (;;) {
        const split = buffered.indexOf('\n\n');
        if (split === -1) {
          const chunk = await reader.read();
          if (chunk.done) return null;
          buffered += chunk.value;
          if (buffered.length > 256 * 1024)
            throw new Error('Tracking frame buffer exceeded');
          continue;
        }
        const lines = buffered.slice(0, split).split('\n');
        buffered = buffered.slice(split + 2);
        if (lines[0] === ': heartbeat') return { event: 'heartbeat', data: {} };
        const event = lines
          .find((line) => line.startsWith('event: '))
          ?.slice(7);
        const data = lines.find((line) => line.startsWith('data: '))?.slice(6);
        const id = lines.find((line) => line.startsWith('id: '))?.slice(4);
        if (event && data)
          return { event, ...(id ? { id } : {}), data: JSON.parse(data) };
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  return { response, next, close: () => abort.abort() };
}
