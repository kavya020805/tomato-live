import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  classify,
  Client,
  HttpFailure,
  maxAttempts,
  retryDelay,
} from '../../scripts/simulator/client.ts';
import { Clock, limiter, Stopped } from '../../scripts/simulator/clock.ts';
import {
  parseCommand,
  profiles,
  reproduction,
  SimulatorConfigError,
  type SimulatorConfig,
} from '../../scripts/simulator/config.ts';
import {
  distribution,
  Metrics,
  percentile,
  reservoirSize,
} from '../../scripts/simulator/metrics.ts';
import {
  chooseStop,
  createLeg,
  positionAt,
  serviceMs,
  type Task,
} from '../../scripts/simulator/movement.ts';
import { paymentEvent } from '../../scripts/simulator/orders.ts';
import {
  exitCode,
  redact,
  Timeline,
  timelineLimit,
  writeReport,
  type Report,
} from '../../scripts/simulator/report.ts';
import {
  assertIdentity,
  assertRunId,
  assertTarget,
  createRunId,
  rejectRedirect,
  removable,
  resourceNames,
  UnsafeTarget,
} from '../../scripts/simulator/safety.ts';
import {
  assertPoint,
  createScenario,
  offset,
  readyAt,
} from '../../scripts/simulator/scenario.ts';
import {
  applyFrame,
  Matcher,
  missingLifecycle,
  newState,
} from '../../scripts/simulator/tracking.ts';
import { judge, type Reconciliation } from '../../scripts/simulator/verify.ts';
import { meters } from '../../src/batching/planner.ts';
import { verifySignature } from '../../src/payments/signature.ts';
import { sign } from '../support/payment.ts';
import { frameParser } from '../support/sse.ts';

function config(...args: string[]): SimulatorConfig {
  const command = parseCommand(args);
  if (command.kind !== 'run') throw new Error('Expected a run');
  return command.config;
}
const running = () => new Clock(new AbortController().signal);

describe('configuration', () => {
  it('reproduces the evaluator scale and accepts documented overrides', () => {
    expect(config('--profile', 'competition', '--all-features')).toMatchObject({
      riders: 100,
      restaurants: 10,
      customers: 300,
      orders: 300,
      capacity: 2,
      seed: 17,
      features: { batching: true, surge: true, rateLimits: true },
    });
    // G2 asks for 100 moving riders, so none may wait in place.
    expect(config('--profile', 'g2')).toMatchObject({
      riders: 100,
      orders: 200,
      patrolMeters: 200,
    });
    expect(config('--profile', 'competition').patrolMeters).toBe(0);
    expect(config('--orders', '4', '--surge')).toMatchObject({
      orders: 4,
      features: { batching: false, surge: true, rateLimits: false },
    });
  });

  it.each([
    [['--profile', 'production'], /profile must be/],
    [['--riders', '0'], /riders/],
    [['--riders', '251'], /riders/],
    [['--customers', '750', '--riders', '250', '--restaurants', '1'], /total/],
    [['--orders', '31'], /three orders/],
    [['--orders', '1.5'], /orders/],
    [['--seed', '-1'], /seed|argument/i],
    [['--seed', '2147483647'], /seed/],
    [['--concurrency', '65'], /concurrency/],
    [['--time-scale', '21'], /timeScale/],
    [['--arrival', 'sometimes'], /arrival/],
    [['--cancellations', '11'], /cancellations/],
    [['--image', '--privileged'], /./],
    [['--target', 'http://13.200.89.70'], /./],
  ])('rejects %j', (args, message) => {
    expect(() => config(...args)).toThrow(SimulatorConfigError);
    expect(() => config(...args)).toThrow(message);
  });

  it('prints a command that rebuilds the same configuration', () => {
    const original = config(
      ...[
        '--profile',
        'development',
        '--seed',
        '23',
        '--batching',
        '--support',
      ],
      ...['--riders', '12', '--arrival', 'burst', '--no-tracking'],
      ...['--patrol-meters', '50'],
    );
    const args = reproduction(original).split(' ').slice(2);
    expect(config(...args)).toEqual(original);
  });
});

describe('scenario', () => {
  it.each(Object.keys(profiles))('is reproducible for %s', (profile) => {
    const first = createScenario(config('--profile', profile, '--seed', '23'));
    expect(
      createScenario(config('--profile', profile, '--seed', '23')),
    ).toEqual(first);
    expect(
      createScenario(config('--profile', profile, '--seed', '24')).orders,
    ).not.toEqual(first.orders);
    const wanted = profiles[profile as keyof typeof profiles];
    expect(first.orders).toHaveLength(wanted.orders);
    expect(first.riders).toHaveLength(wanted.riders);
    for (const order of first.orders) {
      assertPoint(order.delivery);
      const [item] = order.items;
      expect(item!.quantity * item!.unit_price).toBe(order.total);
      expect(order.arrivalMs).toBeLessThanOrEqual(wanted.arrivalSeconds * 1000);
      const { pickup } = first.restaurants[order.restaurant]!;
      expect(meters(pickup, order.delivery)).toBeLessThan(3000);
    }
    // Every kitchen has a resident rider within the default search radius.
    for (const { pickup } of first.restaurants)
      expect(first.riders.some((r) => meters(r.home, pickup) < 3000)).toBe(
        true,
      );
  });

  it('keeps demand fixed when only supply or special orders change', () => {
    const base = createScenario(config('--profile', 'development'));
    const plain = (scenario: typeof base) =>
      scenario.orders.map(({ alias, delivery, arrivalMs, total }) => ({
        alias,
        delivery,
        arrivalMs,
        total,
      }));
    const fewer = createScenario(
      config(
        '--profile',
        'development',
        '--riders',
        '7',
        '--cancellations',
        '6',
      ),
    );
    expect(plain(fewer)).toEqual(plain(base));
    expect(fewer.orders.filter((o) => o.cancel)).toHaveLength(6);
    expect(new Set(fewer.orders.map((o) => o.cancel)).size).toBe(4);
  });

  it('gives mixed demand a corridor and opposing directions', () => {
    const { orders, restaurants } = createScenario(
      config('--profile', 'mixed'),
    );
    const store = orders[0]!.restaurant;
    // One kitchen must offer both compatible and incompatible pairs.
    expect(
      orders.some((o) => o.restaurant === store && o.cohort === 'corridor'),
    ).toBe(true);
    const bearings = orders
      .filter((o) => o.restaurant === store && o.cohort === 'opposed')
      .map((o) =>
        Math.atan2(
          o.delivery.lng - restaurants[store]!.pickup.lng,
          o.delivery.lat - restaurants[store]!.pickup.lat,
        ),
      );
    expect(
      Math.max(...bearings.map((b) => Math.cos(b - bearings[0]!))),
    ).toBeGreaterThan(0.9);
    expect(
      Math.min(...bearings.map((b) => Math.cos(b - bearings[0]!))),
    ).toBeLessThan(-0.9);
  });

  it('moves by metres at any latitude and rejects invalid coordinates', () => {
    for (const lat of [0, 23, -60]) {
      const from = { lat, lng: 179.999 };
      const to = offset(from, 1000, 0);
      expect(Math.abs(meters(from, to) - 1000)).toBeLessThan(5);
      expect(Math.abs(to.lng)).toBeLessThanOrEqual(180);
    }
    for (const point of [
      { lat: 91, lng: 0 },
      { lat: 0, lng: 181 },
      { lat: NaN, lng: 0 },
    ])
      expect(() => assertPoint(point)).toThrow(RangeError);
    expect(() => offset({ lat: 85, lng: 0 }, 1, 1)).toThrow(RangeError);
  });

  it('releases burst preparation together', () => {
    const burst = { preparation: 'burst', timeScale: 4 } as const;
    expect(readyAt(burst, 1000, 40)).toBe(15_000);
    expect(readyAt(burst, 4000, 20)).toBe(15_000);
    expect(readyAt({ ...burst, preparation: 'mixed' }, 1000, 40)).toBe(11_000);
  });
});

describe('isolation', () => {
  it('accepts only literal loopback targets', () => {
    expect(assertTarget('http://127.0.0.1:3000').port).toBe('3000');
    expect(assertTarget('http://[::1]:3000').port).toBe('3000');
    for (const target of [
      'https://13.200.89.70',
      'http://13.200.89.70:3000',
      'http://user:pass@127.0.0.1:3000',
      'http://127.0.0.1.example.com:3000',
      'http://localhost:3000',
      'http://10.0.0.4:3000',
      'https://127.0.0.1:3000',
      'http://127.0.0.1',
      'nonsense',
    ])
      expect(() => assertTarget(target), target).toThrow(UnsafeTarget);
    // The legacy decimal spelling normalizes to the same blocked address.
    expect(() => assertTarget('http://230185286:3000')).toThrow(UnsafeTarget);
  });

  it('refuses every redirect and never sends a request to a remote target', async () => {
    expect(rejectRedirect(200, null)).toBeUndefined();
    expect(() => rejectRedirect(302, 'https://13.200.89.70/')).toThrow(
      /outside/,
    );
    expect(() => rejectRedirect(307, 'http://127.0.0.1:3000/x')).toThrow(
      /unexpected/,
    );
    const metrics = new Metrics();
    let calls = 0;
    const redirecting: typeof fetch = async (_, init) => {
      calls++;
      expect(init?.redirect).toBe('manual');
      return new Response(null, {
        status: 302,
        headers: { location: 'https://13.200.89.70/api/orders' },
      });
    };
    const client = new Client(
      ['http://127.0.0.1:3000'],
      metrics,
      running(),
      1,
      redirecting,
    );
    await expect(client.get('order.read', '/x')).rejects.toThrow(UnsafeTarget);
    expect(calls).toBe(1);
    await expect(
      client.get('order.read', 'https://13.200.89.70/x'),
    ).rejects.toThrow(UnsafeTarget);
    expect(calls).toBe(1);
    expect(
      () => new Client(['http://13.200.89.70:80'], metrics, running(), 1),
    ).toThrow(UnsafeTarget);
  });

  it('requires the exact run database before a direct write', () => {
    const run = createRunId();
    const { database: name, marker } = resourceNames(run);
    expect(() => assertIdentity({ name, marker }, run)).not.toThrow();
    for (const found of [
      undefined,
      { name: 'tomato_live', marker },
      { name, marker: null },
      { name, marker: resourceNames(createRunId()).marker },
    ])
      expect(() => assertIdentity(found, run)).toThrow(UnsafeTarget);
  });

  it('removes only resources with a matching name and label', () => {
    const run = '20261225t101500-0123abcd';
    const prefix = 'tomato-sim-' + run;
    expect(
      removable(
        [
          { name: prefix, run },
          { name: prefix + '-db', run },
          { name: 'tomato-live-db-1', run },
          { name: prefix + '0-db', run },
          { name: prefix + '-worker', run: 'other' },
        ],
        run,
      ),
    ).toEqual([prefix, prefix + '-db']);
    for (const value of ['', '*', '../x', run + ' -f', run.toUpperCase()])
      expect(() => assertRunId(value)).toThrow(UnsafeTarget);
  });
});

describe('requests', () => {
  it('classifies outcomes and retries only temporary ones', () => {
    expect(classify(201, undefined)).toBe('ok');
    expect(classify(409, 'OFFER_UNAVAILABLE', ['OFFER_UNAVAILABLE'])).toBe(
      'expected',
    );
    expect(classify(409, 'OFFER_UNAVAILABLE')).toBe('unexpected');
    expect(classify(429, 'RATE_LIMIT_EXCEEDED')).toBe('rate_limited');
    expect(classify(503, 'RATE_LIMIT_UNAVAILABLE')).toBe('transient');
    expect(classify(401, 'UNAUTHENTICATED')).toBe('unexpected');
    expect(retryDelay('rate_limited', 1, 3)).toBe(3000);
    expect(retryDelay('rate_limited', 1, 9999)).toBe(60_000);
    expect(retryDelay('transport', 2)).toBe(500);
    expect(retryDelay('unexpected', 1)).toBeUndefined();
    expect(retryDelay('transient', maxAttempts)).toBeUndefined();
  });

  it('accepts a settled conflict only after an earlier attempt was lost', async () => {
    const metrics = new Metrics();
    const replies: (() => Response)[] = [
      () => {
        throw new TypeError('socket closed');
      },
      () =>
        Response.json(
          { error: { code: 'PAYMENT_EVENT_REPLAYED' } },
          { status: 409 },
        ),
      () =>
        Response.json(
          { error: { code: 'PAYMENT_EVENT_REPLAYED' } },
          { status: 409 },
        ),
    ];
    const client = new Client(
      ['http://127.0.0.1:3000'],
      metrics,
      running(),
      1,
      async () => replies.shift()!(),
    );
    const options = { json: {}, settled: ['PAYMENT_EVENT_REPLAYED'] };
    const reply = await client.post('payment.webhook', '/w', options);
    expect(reply).toMatchObject({ attempts: 2, outcome: 'expected' });
    await expect(client.post('payment.webhook', '/w', options)).rejects.toThrow(
      HttpFailure,
    );
    expect(metrics.counters('http.')).toEqual({
      'payment.webhook.expected': 1,
      'payment.webhook.transport': 1,
      'payment.webhook.unexpected': 1,
    });
  });

  it('bounds concurrency and releases the slot after a failure', async () => {
    const gate = limiter(3);
    let active = 0,
      peak = 0;
    const results = await Promise.allSettled(
      Array.from({ length: 40 }, (_, i) =>
        gate.run(async () => {
          peak = Math.max(peak, ++active);
          await new Promise((resolve) => setImmediate(resolve));
          active--;
          if (i % 5 === 0) throw new Error('failed');
        }),
      ),
    );
    expect(peak).toBe(3);
    expect(gate.peak).toBe(3);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(8);
    expect(() => limiter(0)).toThrow(RangeError);
  });

  it('wakes waits in time order and rejects all of them on a stop', async () => {
    const stop = new AbortController();
    const clock = new Clock(stop.signal);
    const order: number[] = [];
    const now = clock.now();
    await Promise.all(
      [20, 5, 12].map((ms) => clock.until(now + ms).then(() => order.push(ms))),
    );
    expect(order).toEqual([5, 12, 20]);
    const waits = [clock.after(60_000), clock.after(90_000)];
    stop.abort('interrupted');
    for (const result of await Promise.allSettled(waits))
      expect(result).toMatchObject({ reason: expect.any(Stopped) });
    expect(clock.pending).toBe(0);
    await expect(clock.after(1)).rejects.toThrow(Stopped);
  });

  it('signs the exact payment bytes', () => {
    const { orders } = createScenario(config());
    const raw = paymentEvent('run', orders[0]!, 'order');
    const header = sign(raw, 1_766_000_000, 'key');
    expect(header).toBe(
      't=1766000000,v1=' +
        createHmac('sha256', 'key')
          .update('1766000000.' + raw.toString())
          .digest('hex'),
    );
    expect(JSON.parse(raw.toString()).data.amount).toBe(orders[0]!.total);
    const secret = {
      paymentWebhookSecret: 'key',
      paymentWebhookToleranceSeconds: 300,
    };
    expect(verifySignature(header, raw, secret, 1_766_000_000)).toBe(true);
    const altered = Buffer.concat([raw, Buffer.from(' ')]);
    expect(verifySignature(header, altered, secret, 1_766_000_000)).toBe(false);
  });
});

describe('rider movement', () => {
  const near = { lat: 23, lng: 72 };
  const task = (id: string, index: number, onboard = false): Task => ({
    id,
    index,
    onboard,
    pickup: offset(near, 100 * (index + 1), 0),
    delivery: offset(near, 10, 0),
    acceptedAt: 0,
  });

  it('collects before it delivers, then prefers the nearest legal stop', () => {
    const a = task('a', 0),
      b = task('b', 1);
    // Both deliveries are closer than any pickup, but neither is legal yet.
    expect(chooseStop(near, [b, a], null)).toMatchObject({
      order_id: 'a',
      type: 'PICKUP',
    });
    a.onboard = true;
    expect(chooseStop(near, [b, a], null)).toMatchObject({
      order_id: 'a',
      type: 'DELIVERY',
    });
    // The delivered order leaves the task list and cannot be chosen again.
    expect(chooseStop(near, [b], null)).toMatchObject({ order_id: 'b' });
    expect(() => chooseStop(near, [], null)).toThrow();
  });

  it('follows guidance and rejects a completed or premature stop', () => {
    const a = task('a', 0),
      b = task('b', 1);
    const guided = { ...b.pickup, order_id: 'b', type: 'PICKUP' as const };
    expect(chooseStop(near, [a, b], guided)).toBe(guided);
    expect(() =>
      chooseStop(near, [a, b], { ...guided, type: 'DELIVERY' }),
    ).toThrow(/illegal/);
    expect(() => chooseStop(near, [a], guided)).toThrow(/illegal/);
    b.onboard = true;
    expect(() => chooseStop(near, [a, b], guided)).toThrow(/illegal/);
  });

  it('lets newer work go first only while older work is inside the limit', () => {
    // The newer order is 100 m away, the older one 200 m.
    const older = { ...task('older', 1), acceptedAt: 0 };
    const newer = { ...task('newer', 0), acceptedAt: 50_000 };
    const choose = (now: number, overdueSeconds = 600, timeScale = 4) =>
      chooseStop(near, [newer, older], null, {
        now,
        timeScale,
        overdueSeconds,
      }).order_id;
    // Collecting the newer order takes 27 + 45 modelled seconds.
    expect(choose(131_000)).toBe('newer');
    expect(choose(133_000)).toBe('older');
    // The limit counts modelled seconds, so it scales with travel.
    expect(choose(133_000, 600, 1)).toBe('newer');
    expect(choose(1e9, 0)).toBe('newer');
    // Food on board may always be delivered, whatever is waiting.
    newer.onboard = true;
    expect(choose(1e9)).toBe('newer');
    // Confirmed batch guidance is followed unchanged.
    newer.onboard = false;
    const guided = {
      ...newer.pickup,
      order_id: 'newer',
      type: 'PICKUP' as const,
    };
    expect(
      chooseStop(near, [older, newer], guided, {
        now: 1e9,
        timeScale: 4,
        overdueSeconds: 600,
      }),
    ).toBe(guided);
  });

  it('interpolates travel and scales only its modelled duration', () => {
    const to = offset(near, 1000, 0);
    const real = createLeg(near, to, 500, 1);
    expect(real.durationMs / 1000).toBeCloseTo((real.meters * 1.35) / 5, 6);
    const fast = createLeg(near, to, 500, 4);
    expect(fast.durationMs).toBeCloseTo(real.durationMs / 4, 6);
    expect(fast.meters).toBe(real.meters);
    expect(positionAt(fast, 0)).toEqual(near);
    expect(
      meters(near, positionAt(fast, 500 + fast.durationMs / 2)),
    ).toBeCloseTo(fast.meters / 2, 0);
    expect(positionAt(fast, 1e9)).toEqual(to);
    expect(positionAt(createLeg(near, near, 0, 4), 0)).toEqual(near);
    expect(serviceMs('PICKUP', 4)).toBe(11_250);
    expect(serviceMs('DELIVERY', 4)).toBe(7_500);
  });
});

describe('tracking', () => {
  it('parses frames across arbitrary chunk boundaries', () => {
    const text =
      'retry: 3000\n\n: heartbeat\n\nid: v1.x\nevent: status\ndata: {"a":"é"}\n\n';
    for (const size of [1, 7, text.length]) {
      const parse = frameParser();
      const frames = [];
      for (let i = 0; i < text.length; i += size)
        frames.push(...parse(text.slice(i, i + size)));
      expect(frames).toEqual([
        { event: 'heartbeat', data: {} },
        { event: 'status', id: 'v1.x', data: { a: 'é' } },
      ]);
    }
    expect(() => frameParser(10)('x'.repeat(11))).toThrow(/exceeded/);
  });

  it('separates business events from heartbeats, duplicates and other orders', () => {
    const state = newState('o');
    const send = (event: string, data: object, id?: string) =>
      applyFrame(
        state,
        { event, data: { order_id: 'o', ...data }, ...(id ? { id } : {}) },
        10,
      );
    expect(send('heartbeat', {})).toBe('heartbeat');
    expect(send('snapshot', { sequence: 1, status: 'PLACED' }, 'c1')).toBe(
      'snapshot',
    );
    expect(send('status', { sequence: 2, status: 'ACCEPTED' }, 'c2')).toBe(
      'lifecycle',
    );
    expect(send('status', { sequence: 2, status: 'ACCEPTED' }, 'c2')).toBe(
      'duplicate',
    );
    const location = { location: { lat: 1, lng: 1, received_at: 't' } };
    expect(send('location', location)).toBe('location');
    expect(send('location', location)).toBe('duplicate');
    expect(send('eta', { eta: {} })).toBe('eta');
    expect(state.lastEventId).toBe('c2');
    expect(send('status', { order_id: 'p', sequence: 9 }, 'c9')).toBe(
      'foreign',
    );
    expect(state.lastEventId).toBe('c2');
    expect(missingLifecycle(state)).toBeUndefined();
    send('completed', { sequence: 5, status: 'DELIVERED' });
    expect(state.terminal).toBe('completed');
    expect(missingLifecycle(state)).toEqual({
      expected: 4,
      received: 2,
      missing: 2,
    });
  });

  it('matches either arrival order and ignores replayed positions', () => {
    const seen: number[] = [];
    const matcher = new Matcher((ms) => seen.push(ms), 2);
    matcher.sent('a', 100);
    matcher.seen('a', 130);
    matcher.seen('b', 160);
    matcher.sent('b', 120);
    matcher.seen('a', 500, 400);
    expect(seen).toEqual([30, 40]);
    for (const key of ['c', 'd', 'e']) matcher.sent(key, 0);
    matcher.seen('c', 1);
    expect(seen).toHaveLength(2);
  });
});

describe('metrics', () => {
  it('uses nearest-rank percentiles', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(values, 0.95)).toBe(95);
    expect(percentile([7], 0.5)).toBe(7);
    expect(distribution([3, 1, 2])).toEqual({
      n: 3,
      p50: 2,
      p95: 3,
      p99: 3,
      max: 3,
    });
    expect(distribution([])).toEqual({ n: 0 });
    expect(() => percentile([], 0.5)).toThrow(RangeError);
  });

  it('keeps a bounded sample with an exact count and maximum', () => {
    const metrics = new Metrics();
    const n = reservoirSize * 3;
    for (let i = 1; i <= n; i++) metrics.observe('x', i);
    const result = metrics.distribution('x');
    expect(result).toMatchObject({ n, max: n, sampled: reservoirSize });
    expect(Math.abs(result.p50! / n - 0.5)).toBeLessThan(0.05);
  });
});

const healthy: Reconciliation = {
  counts: {
    created: 3,
    delivered: 2,
    cancelled: 1,
    incomplete: 0,
    pending: 0,
    active: 0,
  },
  facts: {
    occupiedSlots: 0,
    pendingRequests: 0,
    activeRoutes: 0,
    confirmedBatches: 0,
  },
  violations: { overCapacity: 0 },
};
const expected = {
  created: 3,
  delivered: 2,
  cancelled: 1,
  capacity: 2,
  batching: false,
};

describe('verdict and reports', () => {
  it('names each correctness failure and exits nonzero', () => {
    expect(judge(healthy, expected, true)).toEqual([]);
    const broken = {
      ...healthy,
      counts: { ...healthy.counts, delivered: 1, incomplete: 1 },
      violations: { overCapacity: 2 },
    };
    const failures = judge(broken, expected, true);
    expect(failures).toEqual([
      'overCapacity: 2',
      'delivered orders: 1, expected 2',
      'backlog: 1, expected 0',
    ]);
    expect(exitCode('completed', failures)).toBe(1);
    expect(exitCode('completed', [])).toBe(0);
  });

  it('allows remaining work after an interruption, but no broken invariant', () => {
    const partial = {
      ...healthy,
      counts: { ...healthy.counts, delivered: 0, incomplete: 2 },
    };
    expect(judge(partial, expected, false)).toEqual([]);
    expect(exitCode('interrupted', [])).toBe(130);
    const broken = { ...partial, violations: { overCapacity: 1 } };
    expect(exitCode('interrupted', judge(broken, expected, false))).toBe(1);
    expect(exitCode('timed_out', [])).toBe(3);
    expect(
      judge(
        { ...healthy, facts: { ...healthy.facts, confirmedBatches: 1 } },
        expected,
        false,
      ),
    ).toHaveLength(1);
  });

  it('removes tokens, headers and named secrets', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl';
    const result = redact(`a ${jwt} Bearer abcdefgh12 s3cret s3cret`, [
      's3cret',
      '',
    ]);
    expect(result).toEqual({
      text: 'a [REDACTED] [REDACTED] [REDACTED] [REDACTED]',
      found: 4,
    });
    expect(redact('order O001 at 23.02', ['s3cret']).found).toBe(0);
  });

  it('bounds the timeline and keeps lifecycle events ahead of movement', () => {
    const timeline = new Timeline();
    for (let i = 0; i < timelineLimit; i++)
      timeline.add(i, 'rider_moved', 'api', { rider: 'R001' });
    timeline.add(1.6, 'order_delivered', 'api', { order: 'O001' });
    const lines = timeline.text().trimEnd().split('\n');
    expect(lines.length).toBeLessThan(timelineLimit);
    expect(lines.length).toBe(timeline.size);
    expect(lines.length + timeline.dropped).toBe(timelineLimit + 1);
    // Late responses are written in time order.
    const delivered = lines.map((line) => JSON.parse(line) as { t_ms: number });
    expect(delivered.find((event) => 'order' in event)).toEqual({
      t_ms: 2,
      type: 'order_delivered',
      source: 'api',
      order: 'O001',
    });
    const times = delivered.map((event) => event.t_ms);
    expect(times).toEqual(times.toSorted((a, b) => a - b));
  });

  it('limits estimates separately from movement', () => {
    const timeline = new Timeline();
    for (let i = 0; i < 9000; i++) {
      timeline.add(i, 'eta_observed', 'api', { order: `O${i % 300}` });
      timeline.add(i, 'rider_moved', 'api', { rider: `R${i % 100}` });
    }
    const kept = (type: string) =>
      timeline.text().split(`"type":"${type}"`).length - 1;
    expect(kept('rider_moved')).toBe(9000);
    expect(kept('eta_observed')).toBeLessThanOrEqual(3000);
    expect(kept('eta_observed')).toBeGreaterThan(1000);
    expect(timeline.lastMovement).toBe(8999);
  });

  it('thins movement evenly so every rider is covered until the end', () => {
    const timeline = new Timeline();
    const riders = 100;
    const rounds = 400;
    for (let round = 0; round < rounds; round++)
      for (let rider = 0; rider < riders; rider++)
        timeline.add(round * 5_000 + rider, 'rider_moved', 'api', {
          rider: `R${rider}`,
        });
    const events = timeline
      .text()
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { t_ms: number; rider: string });
    expect(events.length).toBeLessThanOrEqual(12_000);
    expect(events.length + timeline.dropped).toBe(riders * rounds);
    const last = new Map(events.map(({ rider, t_ms }) => [rider, t_ms]));
    expect(last.size).toBe(riders);
    expect(Math.min(...last.values())).toBeGreaterThan((rounds - 5) * 5_000);
  });

  it('writes an interrupted report without replacing an existing one', () => {
    const parent = mkdtempSync(join(tmpdir(), 'tomato-sim-test-'));
    try {
      const timeline = new Timeline();
      timeline.add(0, 'run_stopping', 'simulator');
      const report: Report = {
        run: {
          schema_version: 1,
          run_id: createRunId(),
          status: 'interrupted',
          passed: false,
          failures: [],
          incomplete_orders: 4,
          git: { revision: 'abcdef0', dirty: false, api_source_tree: 'tree' },
          started_at: '',
          finished_at: '',
          wall_seconds: 1,
          seed: 17,
          features: config().features,
          config: config(),
          scenario: {},
          infrastructure: { leaked: 'private-value' },
          timeline: {
            events: 1,
            dropped: 0,
            movement_stride: 1,
            last_movement_ms: 0,
          },
          limitations: [],
          reproduce: [],
        },
        metrics: {
          orders: {},
          http: { latency_ms: {} },
          dispatch: { waits_ms: {} },
          tracking: { latency_ms: {}, counts: {} },
        },
        reconciliation: {},
      };
      const written = writeReport(parent, report, timeline, ['private-value']);
      expect(written.redactions).toBe(1);
      expect(readdirSync(written.directory).sort()).toEqual([
        'metrics.json',
        'orders.ndjson',
        'reconciliation.json',
        'report.md',
        'run.json',
        'timeline.ndjson',
      ]);
      const run = JSON.parse(
        readFileSync(join(written.directory, 'run.json'), 'utf8'),
      );
      expect(run).toMatchObject({
        status: 'interrupted',
        passed: false,
        incomplete_orders: 4,
        infrastructure: { leaked: '[REDACTED]' },
      });
      expect(
        readFileSync(join(written.directory, 'report.md'), 'utf8'),
      ).toContain('NOT PASSED');
      expect(() => writeReport(parent, report, timeline, [])).toThrow();
    } finally {
      rmSync(parent, { recursive: true });
    }
  });
});
