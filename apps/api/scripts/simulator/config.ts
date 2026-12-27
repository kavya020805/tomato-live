import { parseArgs } from 'node:util';

export const arrivals = ['burst', 'staggered', 'sustained', 'hot'] as const;
export const preparations = [
  'immediate',
  'staggered',
  'burst',
  'mixed',
] as const;
export const layouts = [
  'compact',
  'city',
  'sparse',
  'contended',
  'mixed',
] as const;
export type Arrival = (typeof arrivals)[number];
export type Preparation = (typeof preparations)[number];
export type Layout = (typeof layouts)[number];

export interface SimulatorConfig {
  profile: ProfileName;
  seed: number;
  features: { batching: boolean; surge: boolean; rateLimits: boolean };
  riders: number;
  restaurants: number;
  customers: number;
  orders: number;
  capacity: number;
  apis: number;
  layout: Layout;
  arrival: Arrival;
  /** Wall-clock window for order creation. */
  arrivalSeconds: number;
  preparation: Preparation;
  /** Wall-clock seconds between GPS reports from one rider. */
  gpsSeconds: number;
  pollMs: number;
  /** Modelled seconds per wall-clock second, for travel, service and cooking. */
  timeScale: number;
  /** Modelled seconds before newer collections may no longer go first. */
  overdueSeconds: number;
  /** Riders without work cruise this far around their home. Zero parks them. */
  patrolMeters: number;
  concurrency: number;
  /** Wall-clock moment of the demand checkpoint. Zero skips it. */
  checkpointSeconds: number;
  maxRuntimeSeconds: number;
  adminSeconds: number;
  tracking: boolean;
  support: boolean;
  cancellations: number;
  replays: number;
  /** Runs the deliberate outages and refusals described in faults.ts. */
  faults: boolean;
  image: string;
  output: string;
  keep: boolean;
}

const base = {
  capacity: 2,
  apis: 2,
  layout: 'city',
  arrival: 'staggered',
  preparation: 'mixed',
  gpsSeconds: 5,
  pollMs: 2000,
  timeScale: 4,
  overdueSeconds: 600,
  patrolMeters: 0,
  concurrency: 32,
  checkpointSeconds: 120,
  adminSeconds: 5,
  tracking: true,
  support: false,
  cancellations: 0,
  faults: false,
} as const;

// Counts, arrival windows and geography. Everything else is shared, so a
// profile never changes the movement or service assumptions. There are two
// exceptions. Throughput exists for its shorter synthetic trips, and g2 asks for
// a fleet that moves, so its riders cruise while they wait for an offer.
export const profiles = {
  smoke: {
    ...base,
    riders: 5,
    restaurants: 2,
    customers: 10,
    orders: 10,
    layout: 'compact',
    preparation: 'immediate',
    arrivalSeconds: 5,
    maxRuntimeSeconds: 420,
    replays: 2,
  },
  development: {
    ...base,
    riders: 20,
    restaurants: 5,
    customers: 60,
    orders: 60,
    arrivalSeconds: 30,
    maxRuntimeSeconds: 900,
    replays: 5,
  },
  competition: {
    ...base,
    riders: 100,
    restaurants: 10,
    customers: 300,
    orders: 300,
    arrivalSeconds: 120,
    maxRuntimeSeconds: 1500,
    replays: 15,
  },
  g2: {
    ...base,
    riders: 100,
    restaurants: 10,
    customers: 200,
    orders: 200,
    patrolMeters: 200,
    arrivalSeconds: 60,
    maxRuntimeSeconds: 1500,
    replays: 10,
  },
  throughput: {
    ...base,
    riders: 100,
    restaurants: 10,
    customers: 300,
    orders: 300,
    layout: 'compact',
    preparation: 'immediate',
    arrivalSeconds: 60,
    timeScale: 10,
    maxRuntimeSeconds: 600,
    replays: 15,
  },
  recovery: {
    ...base,
    riders: 10,
    restaurants: 4,
    customers: 60,
    orders: 60,
    // Short trips and more demand than slots, so work is always waiting.
    layout: 'compact',
    preparation: 'immediate',
    arrivalSeconds: 60,
    maxRuntimeSeconds: 1200,
    replays: 4,
    faults: true,
  },
  concentrated: {
    ...base,
    riders: 100,
    restaurants: 10,
    customers: 300,
    orders: 300,
    layout: 'contended',
    arrival: 'hot',
    preparation: 'burst',
    arrivalSeconds: 40,
    maxRuntimeSeconds: 1800,
    replays: 15,
  },
  mixed: {
    ...base,
    riders: 100,
    restaurants: 10,
    customers: 300,
    orders: 300,
    layout: 'mixed',
    preparation: 'burst',
    arrivalSeconds: 60,
    maxRuntimeSeconds: 1800,
    replays: 15,
  },
} as const satisfies Record<string, Partial<SimulatorConfig>>;
export type ProfileName = keyof typeof profiles;

/** A message that is safe to print. It never carries a credential. */
export class SimulatorConfigError extends Error {}

const ranges = {
  seed: [1, 2147483646],
  riders: [1, 250],
  restaurants: [1, 100],
  customers: [1, 750],
  orders: [1, 1000],
  capacity: [1, 100],
  apis: [1, 3],
  arrivalSeconds: [0, 1800],
  // One rider may send 60 positions a minute, and arrivals add their own.
  gpsSeconds: [2, 30],
  pollMs: [500, 10000],
  timeScale: [1, 20],
  overdueSeconds: [0, 7200],
  patrolMeters: [0, 1000],
  concurrency: [1, 64],
  checkpointSeconds: [0, 3600],
  maxRuntimeSeconds: [10, 7200],
  adminSeconds: [2, 60],
  cancellations: [0, 1000],
  replays: [0, 1000],
} as const satisfies Partial<
  Record<keyof SimulatorConfig, readonly [number, number]>
>;

export function validate(config: SimulatorConfig): SimulatorConfig {
  const fail = (message: string): never => {
    throw new SimulatorConfigError(message);
  };
  for (const [key, [min, max]] of Object.entries(ranges)) {
    const value = config[key as keyof typeof ranges];
    if (!Number.isInteger(value) || value < min || value > max)
      fail(`${key} must be an integer from ${min} to ${max}.`);
  }
  // Limits of POST /api/eval/actors, checked before any container starts.
  if (config.riders + config.restaurants + config.customers > 1000)
    fail('Riders, restaurants and customers must total 1000 or fewer.');
  // The API allows four concurrent streams per customer.
  if (config.orders > config.customers * 3)
    fail('Use at most three orders per customer.');
  if (config.cancellations > config.orders)
    fail('cancellations cannot exceed orders.');
  if (config.replays > config.orders) fail('replays cannot exceed orders.');
  if (config.faults && (!config.tracking || config.apis < 2))
    fail('Fault scenarios need tracking and at least two APIs.');
  if (config.faults && config.orders < config.riders * config.capacity * 1.5)
    fail('Fault scenarios need more orders than the fleet can hold at once.');
  for (const [key, value, allowed] of [
    ['arrival', config.arrival, arrivals],
    ['preparation', config.preparation, preparations],
    ['layout', config.layout, layouts],
  ] as const)
    if (!(allowed as readonly string[]).includes(value))
      fail(`${key} must be one of ${allowed.join(', ')}.`);
  if (
    !/^[a-z0-9][a-z0-9._/-]{0,127}(?::[A-Za-z0-9._-]{1,128})?$/.test(
      config.image,
    )
  )
    fail('image must be a local Docker image reference.');
  if (!config.output.trim()) fail('output must be a directory.');
  return config;
}

const options = {
  profile: { type: 'string', default: 'smoke' },
  seed: { type: 'string' },
  'all-features': { type: 'boolean' },
  batching: { type: 'boolean' },
  surge: { type: 'boolean' },
  'rate-limits': { type: 'boolean' },
  riders: { type: 'string' },
  restaurants: { type: 'string' },
  customers: { type: 'string' },
  orders: { type: 'string' },
  capacity: { type: 'string' },
  apis: { type: 'string' },
  layout: { type: 'string' },
  arrival: { type: 'string' },
  'arrival-seconds': { type: 'string' },
  preparation: { type: 'string' },
  'gps-seconds': { type: 'string' },
  'poll-ms': { type: 'string' },
  'time-scale': { type: 'string' },
  'overdue-seconds': { type: 'string' },
  'patrol-meters': { type: 'string' },
  'checkpoint-seconds': { type: 'string' },
  concurrency: { type: 'string' },
  'max-runtime': { type: 'string' },
  'admin-seconds': { type: 'string' },
  'no-tracking': { type: 'boolean' },
  support: { type: 'boolean' },
  cancellations: { type: 'string' },
  replays: { type: 'string' },
  image: { type: 'string' },
  build: { type: 'boolean' },
  output: { type: 'string' },
  keep: { type: 'boolean' },
  cleanup: { type: 'string' },
  help: { type: 'boolean' },
} as const;

export const usage = `Usage: pnpm simulator --profile <${Object.keys(profiles).join('|')}> [options]
  --seed <n>                 Scenario seed (default 17)
  --all-features             Enable batching, surge and rate limits
  --batching --surge --rate-limits   Enable one feature
  --riders --restaurants --customers --orders --capacity --apis <n>
  --layout <${layouts.join('|')}>
  --arrival <${arrivals.join('|')}>   --arrival-seconds <n>
  --preparation <${preparations.join('|')}>
  --gps-seconds <n>  --poll-ms <n>  --time-scale <n>  --concurrency <n>
  --overdue-seconds <n>      Modelled age that stops newer collections (0 = off)
  --patrol-meters <n>        How far riders without work cruise from home (0 = park)
  --checkpoint-seconds <n>   Demand checkpoint after the first arrival (0 = off)
  --max-runtime <seconds>    Stop and report after this long
  --no-tracking              Skip customer SSE streams
  --support                  Ask support questions using offline fixtures
  --cancellations <n>        Cancel this many orders at mixed stages
  --replays <n>              Repeat this many checkouts, payments and acceptances
  --build                    Build the image from this checkout first
  --image <tag>              Local image (default tomato-live-api:simulator)
  --output <dir>             Report parent directory (default .tools/simulator)
  --keep                     Leave the containers running and print a cleanup command
  --cleanup <run-id>         Remove the containers of one earlier run
The simulator only starts its own local containers. It has no target option.`;

export type Command =
  | { kind: 'help' }
  | { kind: 'cleanup'; run: string }
  | { kind: 'run'; config: SimulatorConfig; build: boolean };

export function parseCommand(argv: string[]): Command {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options, strict: true }));
  } catch (error) {
    throw new SimulatorConfigError(
      error instanceof Error ? error.message : 'Invalid arguments.',
    );
  }
  if (values.help) return { kind: 'help' };
  if (values.cleanup !== undefined)
    return { kind: 'cleanup', run: values.cleanup };
  const profile = values.profile as ProfileName;
  if (!Object.hasOwn(profiles, profile))
    throw new SimulatorConfigError(
      `profile must be one of ${Object.keys(profiles).join(', ')}.`,
    );
  const defaults = profiles[profile];
  const number = (raw: string | undefined, fallback: number) => {
    if (raw === undefined) return fallback;
    return /^\d{1,10}$/.test(raw) ? Number(raw) : NaN;
  };
  const all = values['all-features'] ?? false;
  const config: SimulatorConfig = {
    ...defaults,
    profile,
    seed: number(values.seed, 17),
    features: {
      batching: all || (values.batching ?? false),
      surge: all || (values.surge ?? false),
      rateLimits: all || (values['rate-limits'] ?? false),
    },
    riders: number(values.riders, defaults.riders),
    restaurants: number(values.restaurants, defaults.restaurants),
    customers: number(values.customers, defaults.customers),
    orders: number(values.orders, defaults.orders),
    capacity: number(values.capacity, defaults.capacity),
    apis: number(values.apis, defaults.apis),
    layout: (values.layout ?? defaults.layout) as Layout,
    arrival: (values.arrival ?? defaults.arrival) as Arrival,
    arrivalSeconds: number(values['arrival-seconds'], defaults.arrivalSeconds),
    preparation: (values.preparation ?? defaults.preparation) as Preparation,
    gpsSeconds: number(values['gps-seconds'], defaults.gpsSeconds),
    pollMs: number(values['poll-ms'], defaults.pollMs),
    timeScale: number(values['time-scale'], defaults.timeScale),
    overdueSeconds: number(values['overdue-seconds'], defaults.overdueSeconds),
    patrolMeters: number(values['patrol-meters'], defaults.patrolMeters),
    checkpointSeconds: number(
      values['checkpoint-seconds'],
      defaults.checkpointSeconds,
    ),
    faults: defaults.faults,
    concurrency: number(values.concurrency, defaults.concurrency),
    maxRuntimeSeconds: number(
      values['max-runtime'],
      defaults.maxRuntimeSeconds,
    ),
    adminSeconds: number(values['admin-seconds'], defaults.adminSeconds),
    tracking: !(values['no-tracking'] ?? false),
    support: values.support ?? defaults.support,
    cancellations: number(values.cancellations, defaults.cancellations),
    replays: number(
      values.replays,
      Math.min(defaults.replays, number(values.orders, defaults.orders)),
    ),
    image: values.image ?? 'tomato-live-api:simulator',
    output: values.output ?? '.tools/simulator',
    keep: values.keep ?? false,
  };
  return {
    kind: 'run',
    config: validate(config),
    build: values.build ?? false,
  };
}

/** Reproduces the same effective configuration, including every override. */
export function reproduction(config: SimulatorConfig) {
  const defaults: Record<string, unknown> = profiles[config.profile];
  const args = [
    'pnpm simulator',
    '--profile',
    config.profile,
    '--seed',
    config.seed,
  ];
  const { batching, surge, rateLimits } = config.features;
  if (batching && surge && rateLimits) args.push('--all-features');
  else {
    if (batching) args.push('--batching');
    if (surge) args.push('--surge');
    if (rateLimits) args.push('--rate-limits');
  }
  for (const [flag, key] of [
    ['riders', 'riders'],
    ['restaurants', 'restaurants'],
    ['customers', 'customers'],
    ['orders', 'orders'],
    ['capacity', 'capacity'],
    ['apis', 'apis'],
    ['layout', 'layout'],
    ['arrival', 'arrival'],
    ['arrival-seconds', 'arrivalSeconds'],
    ['preparation', 'preparation'],
    ['gps-seconds', 'gpsSeconds'],
    ['poll-ms', 'pollMs'],
    ['time-scale', 'timeScale'],
    ['overdue-seconds', 'overdueSeconds'],
    ['patrol-meters', 'patrolMeters'],
    ['checkpoint-seconds', 'checkpointSeconds'],
    ['concurrency', 'concurrency'],
    ['max-runtime', 'maxRuntimeSeconds'],
    ['admin-seconds', 'adminSeconds'],
    ['cancellations', 'cancellations'],
    ['replays', 'replays'],
  ] as const)
    if (config[key] !== defaults[key]) args.push('--' + flag, config[key]);
  if (!config.tracking) args.push('--no-tracking');
  if (config.support) args.push('--support');
  return args.join(' ');
}
