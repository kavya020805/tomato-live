import { generator } from './scenario.ts';

export interface Distribution {
  n: number;
  /** Present only when the reservoir discarded observations. */
  sampled?: number;
  p50?: number;
  p95?: number;
  p99?: number;
  max?: number;
}

/** Nearest-rank percentile over an ascending list. */
export function percentile(sorted: number[], fraction: number) {
  if (!sorted.length || !(fraction > 0 && fraction <= 1))
    throw new RangeError('Invalid percentile');
  return sorted[Math.ceil(sorted.length * fraction) - 1]!;
}

const round = (value: number) => Number(value.toFixed(2));
export const reservoirSize = 10_000;

export class Metrics {
  private readonly series = new Map<
    string,
    { n: number; max: number; samples: number[] }
  >();
  private readonly counts = new Map<string, number>();
  private readonly random = generator(1);

  count(name: string, by = 1) {
    this.counts.set(name, (this.counts.get(name) ?? 0) + by);
  }
  get(name: string) {
    return this.counts.get(name) ?? 0;
  }
  sum(prefix: string) {
    let total = 0;
    for (const [name, value] of this.counts)
      if (name.startsWith(prefix)) total += value;
    return total;
  }
  counters(prefix: string) {
    return Object.fromEntries(
      Array.from(this.counts)
        .filter(([name]) => name.startsWith(prefix))
        .map(([name, value]) => [name.slice(prefix.length), value] as const)
        .sort(([a], [b]) => a.localeCompare(b)),
    );
  }
  /** Uniform reservoir sampling keeps memory constant on long runs. */
  observe(name: string, value: number) {
    if (!Number.isFinite(value)) throw new RangeError('Invalid observation');
    let entry = this.series.get(name);
    if (!entry)
      this.series.set(name, (entry = { n: 0, max: -Infinity, samples: [] }));
    entry.n++;
    entry.max = Math.max(entry.max, value);
    if (entry.samples.length < reservoirSize) entry.samples.push(value);
    else {
      const slot = Math.floor(this.random() * entry.n);
      if (slot < reservoirSize) entry.samples[slot] = value;
    }
  }
  distribution(name: string): Distribution {
    const entry = this.series.get(name);
    if (!entry) return { n: 0 };
    return {
      ...distribution(entry.samples),
      n: entry.n,
      max: round(entry.max),
      ...(entry.n > entry.samples.length
        ? { sampled: entry.samples.length }
        : {}),
    };
  }
  distributions(prefix: string) {
    return Object.fromEntries(
      Array.from(this.series.keys())
        .filter((name) => name.startsWith(prefix))
        .sort()
        .map((name) => [name.slice(prefix.length), this.distribution(name)]),
    );
  }
}

export function distribution(values: number[]): Distribution {
  if (!values.length) return { n: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    n: sorted.length,
    p50: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    p99: round(percentile(sorted, 0.99)),
    max: round(sorted.at(-1)!),
  };
}
