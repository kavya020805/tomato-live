import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Point } from '../../src/batching/planner.ts';
import type { SimulatorConfig } from './config.ts';
import type { Distribution } from './metrics.ts';

export const schemaVersion = 1;
/** Where a timeline entry comes from. A reader must be able to tell. */
export type Source = 'simulator' | 'api' | 'database';
export type EventType =
  | 'actor_created'
  | 'order_created'
  | 'payment_confirmed'
  | 'order_accepted'
  | 'order_ready'
  | 'offer_observed'
  | 'assignment_accepted'
  | 'route_confirmed'
  | 'rider_moved'
  | 'order_picked_up'
  | 'order_delivered'
  | 'order_cancelled'
  | 'surge_snapshot'
  | 'rate_limited'
  | 'eta_observed'
  | 'fault_injected'
  | 'run_stopping';

type Fields = {
  order?: string;
  rider?: string;
  customer?: string;
  restaurant?: string;
  role?: string;
  zone?: string;
  cohort?: string;
  point?: Point;
  detail?: Record<string, unknown>;
};

export const timelineLimit = 20_000;
// Movement and estimates are by far the most frequent events. They may never
// crowd out the lifecycle events that a replay depends on.
const budgets = { rider_moved: 12_000, eta_observed: 3_000 } as const;
type Sampled = keyof typeof budgets;

type Entry = { at: number; line: string; type: EventType; sample?: number };

export class Timeline {
  private entries: Entry[] = [];
  private readonly samples = new Map<string, number>();
  private readonly kept = { rider_moved: 0, eta_observed: 0 };
  /** Every n-th sample of an actor is kept. Doubles when a budget is full. */
  readonly stride = { rider_moved: 1, eta_observed: 1 };
  dropped = 0;
  add(at: number, type: EventType, source: Source, fields: Fields = {}) {
    const entry: Entry = {
      type,
      at: Math.round(at),
      line: JSON.stringify({ t_ms: Math.round(at), type, source, ...fields }),
    };
    if (type === 'rider_moved' || type === 'eta_observed') {
      const key = `${type} ${type === 'rider_moved' ? fields.rider : fields.order}`;
      entry.sample = this.samples.get(key) ?? 0;
      this.samples.set(key, entry.sample + 1);
      if (entry.sample % this.stride[type]) {
        this.dropped++;
        return;
      }
      if (this.kept[type] >= budgets[type]) this.thin(type);
      // The stride may have doubled, or thinning may have freed nothing.
      if (
        entry.sample % this.stride[type] ||
        this.kept[type] >= budgets[type]
      ) {
        this.dropped++;
        return;
      }
    }
    if (this.entries.length >= timelineLimit) {
      this.dropped++;
      return;
    }
    if (type === 'rider_moved' || type === 'eta_observed') this.kept[type]++;
    this.entries.push(entry);
  }
  /** Halves every actor's sampling rate, so a long run stays covered to the end. */
  private thin(type: Sampled) {
    this.stride[type] *= 2;
    const before = this.entries.length;
    this.entries = this.entries.filter(
      (entry) => entry.type !== type || entry.sample! % this.stride[type] === 0,
    );
    const removed = before - this.entries.length;
    this.kept[type] -= removed;
    this.dropped += removed;
  }
  /** Time of the last retained movement, to compare with the last delivery. */
  get lastMovement() {
    return this.entries.reduce(
      (last, { type, at }) =>
        type === 'rider_moved' ? Math.max(last, at) : last,
      0,
    );
  }
  get size() {
    return this.entries.length;
  }
  /** Responses finish out of order. The file is in time order. */
  text() {
    return this.entries
      .toSorted((a, b) => a.at - b.at)
      .map(({ line }) => `${line}\n`)
      .join('');
  }
}

export type Status = 'completed' | 'interrupted' | 'timed_out' | 'failed';
export const exitCodes = {
  passed: 0,
  incorrect: 1,
  refused: 2,
  failed: 3,
  interrupted: 130,
} as const;

/** Any failed check outranks how the run ended. */
export function exitCode(status: Status, failures: string[]) {
  if (failures.length) return exitCodes.incorrect;
  if (status === 'interrupted') return exitCodes.interrupted;
  return status === 'completed' ? exitCodes.passed : exitCodes.failed;
}

const token = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const authorization = /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi;
/** Last line of defence. Nothing should reach a report that needs this. */
export function redact(text: string, secrets: string[]) {
  let found = 0;
  const hide = () => {
    found++;
    return '[REDACTED]';
  };
  let clean = text.replace(token, hide).replace(authorization, hide);
  for (const secret of secrets)
    if (secret) clean = clean.replaceAll(secret, hide);
  return { text: clean, found };
}

export interface Report {
  run: {
    schema_version: number;
    run_id: string;
    status: Status;
    passed: boolean;
    failures: string[];
    incomplete_orders: number;
    git: { revision: string; dirty: boolean; api_source_tree: string };
    started_at: string;
    finished_at: string;
    wall_seconds: number;
    seed: number;
    features: SimulatorConfig['features'];
    config: Omit<SimulatorConfig, 'output'>;
    scenario: Record<string, unknown>;
    infrastructure: Record<string, unknown>;
    timeline: {
      events: number;
      dropped: number;
      movement_stride: number;
      last_movement_ms: number;
    };
    limitations: string[];
    reproduce: string[];
  };
  metrics: Record<string, unknown>;
  reconciliation: unknown;
}

export const limitations = [
  'Travel follows straight lines at a fixed speed and detour factor. No road network or traffic is modelled.',
  'Modelled durations are divided by the time scale. Server ETA values keep real seconds, so they overstate the accelerated trip.',
  'All actors, containers and the simulator share one host and one source address.',
  'A seed fixes the initial scenario. Request interleaving and dispatch order still vary between runs.',
  'Support answers use an offline fixture or local rules. No hosted AI model is called.',
];

const show = (d: Distribution | undefined) =>
  d?.n
    ? `| ${d.n} | ${d.p50} | ${d.p95} | ${d.p99} | ${d.max} |`
    : '| 0 | – | – | – | – |';

type Table = Record<string, Distribution>;
export function markdown({ run, metrics, reconciliation }: Report) {
  const http = metrics.http as { latency_ms: Table; outcomes: object };
  const dispatch = metrics.dispatch as { waits_ms: Table };
  const tracking = metrics.tracking as { latency_ms: Table; counts: object };
  const json = (value: unknown) =>
    '```json\n' + JSON.stringify(value, null, 2) + '\n```';
  const table = (rows: Table) =>
    [
      '| Measure | n | p50 | p95 | p99 | max |',
      '| --- | ---: | ---: | ---: | ---: | ---: |',
      ...Object.entries(rows).map(([name, d]) => `| ${name} ${show(d)}`),
    ].join('\n');
  const on = (value: boolean) => (value ? 'on' : 'off');
  return `# Simulator run ${run.run_id}

**${run.passed ? 'PASSED' : 'NOT PASSED'}** · status ${run.status} · profile ${run.config.profile} · seed ${run.seed}

Batching ${on(run.features.batching)}, surge ${on(run.features.surge)}, rate limits ${on(run.features.rateLimits)}. ${run.config.riders} riders, ${run.config.restaurants} restaurants, ${run.config.customers} customers, ${run.config.orders} orders, capacity ${run.config.capacity}. ${run.wall_seconds} seconds of wall time at revision \`${run.git.revision.slice(0, 7)}\`${run.git.dirty ? ' with uncommitted changes' : ''}.

${run.failures.length ? '## Failures\n\n' + run.failures.map((f) => '- ' + f).join('\n') + '\n' : ''}
## Orders

${json(metrics.orders)}

## Demand checkpoint

${json(metrics.checkpoint)}

## Fleet

${json(metrics.fleet)}

${metrics.faults ? '## Deliberate faults\n\n' + json(metrics.faults) + '\n' : ''}
## Independent reconciliation

${json(reconciliation)}

## Order stages, database clock, milliseconds

${table(dispatch.waits_ms)}

${json(metrics.longest_pickup_waits)}

## HTTP latency, client monotonic clock, milliseconds

${table(http.latency_ms)}

## Tracking latency, client monotonic clock, milliseconds

${table(tracking.latency_ms)}

${json(tracking.counts)}

## Bonus features

${json(metrics.features)}

## Infrastructure samples

${json(metrics.infrastructure)}

## Client and server diagnostics

${json(metrics.diagnostics)}

## Limits of this evidence

${run.limitations.map((line) => '- ' + line).join('\n')}

## Reproduce

\`\`\`sh
${run.reproduce.join('\n')}
\`\`\`
`;
}

/** Creates a new directory. An existing report is never overwritten. */
export function writeReport(
  parent: string,
  report: Report,
  timeline: Timeline,
  secrets: string[],
  orders: object[] = [],
) {
  const directory = join(parent, report.run.run_id);
  mkdirSync(parent, { recursive: true });
  mkdirSync(directory);
  const files = {
    'timeline.ndjson': timeline.text(),
    'orders.ndjson': orders.map((row) => JSON.stringify(row) + '\n').join(''),
    'metrics.json': JSON.stringify(report.metrics, null, 2) + '\n',
    'reconciliation.json':
      JSON.stringify(report.reconciliation, null, 2) + '\n',
    'report.md': markdown(report),
    'run.json': JSON.stringify(report.run, null, 2) + '\n',
  };
  let found = 0;
  for (const [name, content] of Object.entries(files)) {
    const clean = redact(content, secrets);
    found += clean.found;
    writeFileSync(join(directory, name), clean.text, { flag: 'wx' });
  }
  return { directory, redactions: found };
}
