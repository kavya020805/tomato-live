import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../api/http.ts';

export type Polled<T> = {
  data: T | null;
  /** When the shown data arrived. Older data stays, and is marked as such. */
  at: number | null;
  error: ApiError | null;
  loading: boolean;
  refresh: () => void;
};

type Result<T> = {
  source: unknown;
  data: T | null;
  at: number | null;
  error: ApiError | null;
};

/**
 * Reads something again and again while the page is visible. A new source drops
 * the old answer at once, and an answer that comes too late is ignored.
 */
export function usePolled<T>(
  read: ((signal: AbortSignal) => Promise<T>) | null,
  everyMs: number,
): Polled<T> {
  const [result, setResult] = useState<Result<T> | null>(null);
  const [loading, setLoading] = useState(false);
  const again = useRef<() => void>(() => undefined);

  useEffect(() => {
    if (!read) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    const run = async () => {
      if (running) return;
      running = true;
      clearTimeout(timer);
      setLoading(true);
      let pause = everyMs;
      try {
        const data = await read(abort.signal);
        if (abort.signal.aborted) return;
        setResult({ source: read, data, at: Date.now(), error: null });
      } catch (cause) {
        if (abort.signal.aborted) return;
        const error =
          cause instanceof ApiError
            ? cause
            : new ApiError(0, 'UNEXPECTED', 'Something in this page failed.');
        pause = Math.max(pause, (error.retryAfter ?? 0) * 1000);
        setResult((last) =>
          last?.source === read
            ? { ...last, error }
            : { source: read, data: null, at: null, error },
        );
      } finally {
        running = false;
        if (!abort.signal.aborted) {
          setLoading(false);
          timer = setTimeout(() => {
            if (!document.hidden) void run();
          }, pause);
        }
      }
    };
    const visible = () => {
      if (!document.hidden) void run();
    };
    again.current = () => void run();
    document.addEventListener('visibilitychange', visible);
    void run();
    return () => {
      abort.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visible);
    };
  }, [read, everyMs]);

  const current = result?.source === read ? result : null;
  return {
    data: current?.data ?? null,
    at: current?.at ?? null,
    error: current?.error ?? null,
    loading: read !== null && loading,
    refresh: useCallback(() => again.current(), []),
  };
}
