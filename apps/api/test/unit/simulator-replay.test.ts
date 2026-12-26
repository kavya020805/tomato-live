import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  buildReplay,
  formatReplay,
  replaySchema,
  ReplayError,
  validateReplay,
  type Replay,
  type RunFiles,
} from '../../scripts/simulator/replay.ts';
import { offset } from '../../scripts/simulator/scenario.ts';

const home = { lat: 23, lng: 72 };
const interval = 5000;
type Line = RunFiles['timeline'][number];

/** A short recorded run: O001 is delivered, O002 is cancelled. */
function recording(rounds = 40): RunFiles {
  const api = (t_ms: number, type: string, rest: Partial<Line> = {}): Line => ({
    t_ms,
    type,
    source: 'api',
    ...rest,
  });
  const o1 = { order: 'O001' };
  const mine = { ...o1, rider: 'R001' };
  const end = 10_000 + rounds * interval;
  const timeline: Line[] = [
    api(100, 'actor_created', {
      role: 'restaurant',
      restaurant: 'S001',
      point: home,
    }),
    ...['R001', 'R002'].map((rider) =>
      api(100, 'actor_created', { role: 'rider', rider, point: home }),
    ),
    ...['C001', 'C002'].map((customer) =>
      api(100, 'actor_created', { role: 'customer', customer }),
    ),
    ...['O001', 'O002'].map((order, i) =>
      api(5000, 'order_created', {
        order,
        customer: `C00${i + 1}`,
        restaurant: 'S001',
        point: offset(home, 500, 500),
      }),
    ),
    api(5100, 'payment_confirmed', o1),
    api(5200, 'order_accepted', o1),
    api(5300, 'order_cancelled', { order: 'O002' }),
    api(5400, 'order_ready', o1),
    api(6000, 'offer_observed', mine),
    api(6100, 'assignment_accepted', mine),
    api(9000, 'order_picked_up', mine),
    api(end, 'order_delivered', mine),
    api(end + 5, 'eta_observed', { ...o1, detail: { stage: 'DELIVERED' } }),
    {
      ...api(end + 10, 'run_stopping', { detail: { status: 'completed' } }),
      source: 'simulator',
    },
  ];
  for (let i = 1; 5000 + i * interval < end; i++)
    timeline.push(
      api(5000 + i * interval, 'rider_moved', {
        rider: 'R001',
        point: offset(home, i, i),
      }),
      // This rider stands still and never gets work.
      api(5000 + i * interval, 'rider_moved', { rider: 'R002', point: home }),
    );
  timeline.sort((a, b) => a.t_ms - b.t_ms);
  return {
    run: {
      run_id: '20261226t101500-0123abcd',
      passed: true,
      status: 'completed',
      seed: 23,
      started_at: '2026-12-26T10:15:00.000Z',
      git: { revision: 'a'.repeat(40) },
      features: { batching: true, surge: true, rateLimits: true },
      config: {
        profile: 'development',
        layout: 'city',
        capacity: 2,
        timeScale: 4,
        gpsSeconds: 5,
      },
      timeline: { movement_stride: 1 },
      reproduce: [
        'docker build -t x .',
        'pnpm simulator --profile development',
      ],
    },
    metrics: {
      fleet: { moved: 1 },
      dispatch: {
        waits_ms: { 'READY to first offer': { p50: 200, p95: 900 } },
      },
      features: {
        batches: { confirmed: 0 },
        surge: { reordered_offers: 0 },
      },
    },
    violations: { overCapacity: 0 },
    timeline,
  };
}
const example = () => buildReplay(recording());
/** Validates a changed copy and returns the first problem. */
function problem(change: (replay: Replay) => void): string {
  const copy = structuredClone(example());
  change(copy);
  try {
    validateReplay(copy);
  } catch (error) {
    if (error instanceof ReplayError) return error.problems.join('; ');
    throw error;
  }
  return 'valid';
}

describe('replay export', () => {
  it('relabels recorded events without adding any', () => {
    const source = recording();
    const replay = buildReplay(source);
    expect(problem(() => {})).toBe('valid');
    expect(replay.orders.map((o) => o.outcome)).toEqual([
      'DELIVERED',
      'CANCELLED',
    ]);
    // Playback starts one second before the first order.
    expect(replay.events[0]).toMatchObject({
      t_ms: 1000,
      type: 'order_created',
    });
    expect(replay.events.at(-1)).toMatchObject({
      type: 'run_stopping',
      evidence: 'simulated',
    });
    const recorded = new Set(
      source.timeline.map((e) => `${e.t_ms - 4000} ${e.type}`),
    );
    for (const event of replay.events)
      expect(recorded).toContain(`${event.t_ms} ${event.type}`);
    // One resting position is enough for a rider that never moves.
    const moves = (rider: string) =>
      replay.events.filter((e) => e.type === 'rider_moved' && e.rider === rider)
        .length;
    expect(moves('R002')).toBe(1);
    expect(moves('R001')).toBeGreaterThan(35);
  });

  it('keeps movement to the end of a run longer than the old cut-off', () => {
    // Phase 11A stopped recording movement after 565 seconds.
    const replay = buildReplay(recording(240));
    const last = replay.events.findLast((e) => e.type === 'rider_moved')!;
    expect(replay.clock.duration_ms).toBeGreaterThan(1_200_000);
    expect(replay.clock.duration_ms - last.t_ms).toBeLessThanOrEqual(
      2 * interval,
    );
    // The same run with its late movement missing is refused.
    const cut = recording(240);
    cut.timeline = cut.timeline.filter(
      (e) => e.type !== 'rider_moved' || e.t_ms < 565_380,
    );
    expect(() => buildReplay(cut)).toThrow(/gap in the movement/);
  });

  it('formats one event per line and reads back the same document', () => {
    const replay = example();
    const text = formatReplay(replay);
    expect(validateReplay(JSON.parse(text))).toEqual(replay);
    expect(text.split('\n').length).toBeGreaterThan(replay.events.length);
  });

  it('refuses a run that failed or broke an invariant', () => {
    const source = recording();
    expect(() =>
      buildReplay({ ...source, run: { ...source.run, passed: false } }),
    ).toThrow(/did not pass/);
    expect(() =>
      buildReplay({ ...source, violations: { overCapacity: 1 } }),
    ).toThrow(ReplayError);
  });
});

describe('replay validation', () => {
  it('reports missing, unknown and unsupported parts', () => {
    expect(problem((r) => delete (r as Partial<Replay>).clock)).toContain(
      '/clock',
    );
    expect(
      problem((r) => delete (r.events[0] as { t_ms?: number }).t_ms),
    ).toContain('t_ms');
    expect(problem((r) => Object.assign(r, { extra: 1 }))).toContain('/extra');
    for (const schema_version of [0, 2, '1'])
      expect(problem((r) => Object.assign(r, { schema_version }))).toBe(
        'unsupported schema version',
      );
    for (const input of [null, 'text', [], {}])
      expect(() => validateReplay(input)).toThrow(ReplayError);
  });

  it('requires time order', () => {
    expect(
      problem((r) => {
        [r.events[2], r.events[8]] = [r.events[8]!, r.events[2]!];
      }),
    ).toContain('out of time order');
    expect(problem((r) => (r.clock.duration_ms = 10))).toContain(
      'after the end',
    );
  });

  it('requires one correct terminal state for each order', () => {
    const drop = (type: string) =>
      problem((r) => (r.events = r.events.filter((e) => e.type !== type)));
    expect(drop('order_delivered')).toContain('no matching terminal event');
    expect(drop('order_picked_up')).toContain('lacks order_picked_up');
    expect(drop('run_stopping')).toContain('no final event');
    expect(problem((r) => (r.orders[1]!.outcome = 'DELIVERED'))).toContain(
      'O002 has no matching terminal event',
    );
    expect(
      problem((r) => {
        const done = r.events.find((e) => e.type === 'order_delivered')!;
        done.rider = 'R002';
      }),
    ).toContain('different rider');
    expect(
      problem((r) => {
        const last = r.events.at(-1)!;
        r.events.splice(-1, 0, {
          ...{ t_ms: last.t_ms, type: 'order_ready', order: 'O002' },
          evidence: 'observed',
        });
      }),
    ).toContain('continues after its terminal event');
  });

  it('rejects impossible or misplaced coordinates', () => {
    const move = (r: Replay) =>
      r.events.find((e) => e.type === 'rider_moved' && e.rider === 'R001')!;
    expect(problem((r) => (move(r).point!.lat = 91))).toContain('/point/lat');
    expect(problem((r) => (move(r).point!.lng = NaN))).toContain('/point/lng');
    expect(problem((r) => (move(r).point!.lat = 50))).toContain(
      'outside the bounds',
    );
    expect(problem((r) => delete move(r).point)).toContain(
      'without a position',
    );
  });

  it('refuses secrets and database identifiers without repeating them', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl';
    for (const detail of [
      { note: jwt },
      { note: 'Bearer abcdefgh12' },
      { rider_id: '0b0f7a52-52f1-4ed0-9d44-0f0b8b3b1c11' },
      { note: 'postgresql://postgres:pw@127.0.0.1/x' },
      { access_token: 'x' },
    ]) {
      const found = problem((r) => (r.events[0]!.detail = detail));
      expect(found).toMatch(/^contains a/);
      for (const value of Object.values(detail))
        if (value.length > 1) expect(found).not.toContain(value);
    }
  });
});

describe('checked-in demonstration replay', () => {
  const folder = join(import.meta.dirname, '../../../../docs/replay');

  it('is valid, small and comes from a complete run', () => {
    const text = readFileSync(join(folder, 'demo.json'), 'utf8');
    const replay = validateReplay(JSON.parse(text));
    expect(gzipSync(text).length).toBeLessThan(1024 * 1024);
    expect(replay.metrics.delivered).toBe(replay.orders.length);
    expect(replay.metrics.confirmed_batches).toBeGreaterThan(0);
    const types = new Set(replay.events.map((e) => e.type));
    for (const type of ['route_confirmed', 'surge_snapshot', 'eta_observed'])
      expect(types).toContain(type);
  });

  it('matches the published JSON Schema', () => {
    const schema = readFileSync(join(folder, 'schema.json'), 'utf8');
    expect(JSON.parse(schema)).toEqual(
      JSON.parse(JSON.stringify(replaySchema)),
    );
  });
});
