export const policyVersion = 'gcra-v1';

type Settings = {
  perMinute: number;
  burst: number;
  subject: 'actor' | 'ip';
  // Applies only when the shared store cannot decide.
  unavailable: 'admit' | 'refuse';
};
const actor = { subject: 'actor', unavailable: 'admit' } as const;

// Provisional limits. Bursts cover the assessed 410-actor workload.
export const policies = {
  login: { perMinute: 10, burst: 10, subject: 'ip', unavailable: 'refuse' },
  provision: { perMinute: 30, burst: 30, subject: 'ip', unavailable: 'refuse' },
  identity: { ...actor, perMinute: 240, burst: 120 },
  // One customer can send 100 simultaneous retries of the same checkout.
  order_create: { ...actor, perMinute: 30, burst: 100 },
  order_read: { ...actor, perMinute: 240, burst: 120 },
  // One restaurant can receive all 300 orders and move each one twice.
  order_status: { ...actor, perMinute: 600, burst: 600 },
  location: { ...actor, perMinute: 60, burst: 60 },
  offer_read: { ...actor, perMinute: 240, burst: 120 },
  // Like checkout, 100 simultaneous retries must all get their answer.
  offer_accept: { ...actor, perMinute: 60, burst: 100 },
  route_read: { ...actor, perMinute: 240, burst: 120 },
  tracking: { ...actor, perMinute: 20, burst: 20 },
  support: { ...actor, perMinute: 10, burst: 10, unavailable: 'refuse' },
  admin: { ...actor, perMinute: 60, burst: 60 },
  demo_create: { perMinute: 6, burst: 6, subject: 'ip', unavailable: 'refuse' },
  demo_action: { ...actor, perMinute: 60, burst: 30, unavailable: 'refuse' },
} as const satisfies Record<string, Settings>;
export type PolicyName = keyof typeof policies;
export type Limit = Pick<Settings, 'perMinute' | 'burst'>;

const minuteUs = 60_000_000;

// Integer microseconds match PostgreSQL timestamp resolution.
export function timing({ perMinute, burst }: Limit) {
  if (
    !Number.isSafeInteger(perMinute) ||
    perMinute < 1 ||
    minuteUs % perMinute !== 0 ||
    !Number.isSafeInteger(burst) ||
    burst < 1 ||
    burst > 10_000
  )
    throw new RangeError('Invalid rate limit');
  const intervalUs = minuteUs / perMinute;
  return {
    intervalUs,
    // The largest backlog that still leaves room for one request.
    horizonUs: intervalUs * (burst - 1),
    windowUs: intervalUs * burst,
  };
}

// Backlog is the theoretical arrival time minus now. This is the executable
// model of the conditional write in store.ts. Undefined means rejected.
export function admit(limit: Limit, backlogUs: number) {
  const { intervalUs, horizonUs } = timing(limit);
  if (!Number.isFinite(backlogUs)) throw new RangeError('Invalid backlog');
  if (backlogUs <= horizonUs) return Math.max(0, backlogUs) + intervalUs;
}

const seconds = (us: number) => Math.max(0, Math.ceil(us / 1_000_000));

export function describe(limit: Limit, backlogUs: number, allowed: boolean) {
  const { intervalUs, horizonUs, windowUs } = timing(limit);
  if (!Number.isFinite(backlogUs)) throw new RangeError('Invalid backlog');
  return {
    remaining: allowed
      ? Math.max(0, Math.floor((windowUs - backlogUs) / intervalUs))
      : 0,
    resetSeconds: seconds(backlogUs),
    windowSeconds: seconds(windowUs),
    // Allowance can recover between the rejection and this calculation.
    retrySeconds: allowed ? 0 : Math.max(1, seconds(backlogUs - horizonUs)),
  };
}
