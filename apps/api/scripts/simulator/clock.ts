/** Work ended because the run is stopping. Never a failure by itself. */
export class Stopped extends Error {}

/**
 * Every wait in a run shares one timer and one queue. Stopping rejects all of
 * them at once, so an interrupted run leaves no scheduled work behind.
 */
export class Clock {
  readonly origin = performance.now();
  readonly signal: AbortSignal;
  /** Resolves when the run stops. */
  readonly stopped: Promise<void>;
  private queue: {
    at: number;
    resolve: () => void;
    reject: (e: Error) => void;
  }[] = [];
  private timer: NodeJS.Timeout | undefined;

  constructor(signal: AbortSignal) {
    this.signal = signal;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.stopped = promise;
    signal.addEventListener('abort', () => {
      resolve();
      clearTimeout(this.timer);
      for (const item of this.queue.splice(0)) item.reject(new Stopped());
    });
  }

  /** Monotonic milliseconds since the run began. */
  now() {
    return performance.now() - this.origin;
  }
  check() {
    if (this.signal.aborted) throw new Stopped();
  }
  get pending() {
    return this.queue.length;
  }
  until(at: number) {
    return new Promise<void>((resolve, reject) => {
      if (this.signal.aborted) return reject(new Stopped());
      let low = 0,
        high = this.queue.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (this.queue[middle]!.at <= at) low = middle + 1;
        else high = middle;
      }
      this.queue.splice(low, 0, { at, resolve, reject });
      if (low === 0) this.arm();
    });
  }
  after(ms: number) {
    return this.until(this.now() + ms);
  }
  private arm() {
    clearTimeout(this.timer);
    const next = this.queue[0];
    if (!next) return;
    this.timer = setTimeout(
      () => {
        while (this.queue[0] && this.queue[0].at <= this.now())
          this.queue.shift()!.resolve();
        this.arm();
      },
      Math.max(0, Math.ceil(next.at - this.now())),
    );
  }
}

/** Limits simultaneous work. Waiters start in arrival order. */
export function limiter(limit: number) {
  if (!Number.isInteger(limit) || limit < 1)
    throw new RangeError('Invalid concurrency');
  const waiting: (() => void)[] = [];
  let active = 0,
    peak = 0;
  return {
    async run<T>(task: () => Promise<T>): Promise<T> {
      if (active >= limit)
        await new Promise<void>((resolve) => waiting.push(resolve));
      else active++;
      peak = Math.max(peak, active);
      try {
        return await task();
      } finally {
        // Hand the slot to the next waiter instead of releasing it.
        const next = waiting.shift();
        if (next) next();
        else active--;
      }
    },
    get peak() {
      return peak;
    },
  };
}
