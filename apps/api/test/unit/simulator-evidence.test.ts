import { describe, expect, it } from 'vitest';
import { Clock } from '../../scripts/simulator/clock.ts';
import { matchSlow } from '../../scripts/simulator/diagnostics.ts';
import { judgeReoffer, type OfferRow } from '../../scripts/simulator/faults.ts';
import {
  fullPeriods,
  overlap,
  pickupWaits,
  stageWaits,
  stateAt,
  type OrderTimes,
} from '../../scripts/simulator/lifecycle.ts';
import { admit } from '../../scripts/simulator/orders.ts';
import type { World } from '../../scripts/simulator/world.ts';

describe('open-loop demand', () => {
  it('launches on schedule while earlier orders are still running', async () => {
    const stop = new AbortController();
    const clock = new Clock(stop.signal);
    const launched: number[] = [];
    const orders = [0, 20, 40, 60].map((arrivalMs) => ({ arrivalMs }));
    const start = clock.now();
    const admission = admit(
      { clock, scenario: { orders } } as unknown as World,
      start,
      // No order finishes before the end of the window.
      async () => {
        launched.push(clock.now() - start);
        await clock.after(150);
      },
    );
    await clock.after(100);
    expect(launched).toHaveLength(4);
    launched.forEach((at, i) => expect(at).toBeGreaterThanOrEqual(i * 20 - 1));
    await admission;
    stop.abort();
  });
});

describe('ignored offers', () => {
  const first: OfferRow = {
    rider: 'a',
    state: 'EXPIRED',
    held: 30.2,
    since_deadline: -30,
    accepted: false,
    untried_eligible: 3,
  };
  const second = (change: Partial<OfferRow>): OfferRow => ({
    rider: 'b',
    state: 'COMPLETED',
    held: 90,
    since_deadline: 1,
    accepted: true,
    untried_eligible: 0,
    ...change,
  });
  const verdict = (next?: OfferRow, start = first, delivered = true) =>
    judgeReoffer(next ? [start, next] : [start], delivered).passed;

  it('accepts another rider, or the same one when nobody else can go', () => {
    expect(verdict(second({}))).toBe(true);
    const back = { rider: 'a', since_deadline: 106 };
    expect(verdict(second(back))).toBe(true);
    expect(verdict(second({ ...back, untried_eligible: 1 }))).toBe(false);
    expect(verdict(second({ ...back, since_deadline: 29 }))).toBe(false);
  });

  it('rejects early release, a lost order and an undelivered order', () => {
    expect(verdict(second({}), { ...first, held: 29.9 })).toBe(false);
    expect(verdict(second({}), { ...first, state: 'CANCELLED' })).toBe(false);
    expect(verdict()).toBe(false);
    expect(verdict(second({}), first, false)).toBe(false);
  });
});

describe('latency outliers', () => {
  it('separates time spent in the API from time lost outside it', () => {
    const request = {
      operation: 'rider.location',
      started_ms: 1000,
      ms: 1500,
      api: 1,
    };
    const server = (api: number, ended_ms: number, ms: number) =>
      matchSlow([request], [{ api, ended_ms, ms }])[0]!.server_ms;
    expect(server(1, 2480, 1470)).toBe(1470);
    expect(server(2, 2480, 1470)).toBeNull();
    // A stream that closed meanwhile lasted far longer than the request.
    expect(server(1, 2000, 60_000)).toBeNull();
    expect(server(1, 9000, 1470)).toBeNull();
    expect(matchSlow([request], [])).toEqual([{ ...request, server_ms: null }]);
  });
});

describe('stored order history', () => {
  const order = (id: string, times: Partial<OrderTimes>): OrderTimes => ({
    id,
    created: 0,
    paid: null,
    ready: null,
    offered: null,
    assigned: null,
    pickedUp: null,
    delivered: null,
    cancelled: null,
    rider: null,
    offers: 0,
    ...times,
  });
  const past = {
    orders: [
      order('a', {
        ...{ paid: 1, ready: 10, offered: 20, assigned: 30, pickedUp: 200 },
        ...{ delivered: 300, rider: 'r', offers: 1 },
      }),
      order('b', {
        ...{ created: 5, paid: 6, ready: 40, offered: 90, assigned: 100 },
        ...{ pickedUp: 120, delivered: 180, rider: 'r', offers: 1 },
      }),
      order('c', { created: 110, paid: 111, ready: 120, cancelled: 130 }),
      order('d', { created: 150 }),
    ],
    slots: [
      { from: 20, to: 300 },
      { from: 90, to: 180 },
    ],
  };

  it('reports every order at one instant without losing any', () => {
    expect(stateAt(past, 100)).toEqual({
      ...{ created: 2, paid: 2, ready: 2, offered: 2, assigned: 2 },
      ...{ picked_up: 0, delivered: 0, cancelled: 0, unfinished: 2 },
      ...{ ready_without_assignment: 0, occupied_slots: 2 },
    });
    expect(stateAt(past, 50)).toMatchObject({
      ready: 2,
      assigned: 1,
      ready_without_assignment: 1,
      occupied_slots: 1,
    });
    const end = stateAt(past, 1000);
    expect(end).toMatchObject({ created: 4, delivered: 2, cancelled: 1 });
    expect(end.unfinished + end.delivered + end.cancelled).toBe(end.created);
  });

  it('separates stage waits and finds overtaken pickups', () => {
    const waits = stageWaits(past, 2);
    expect(waits['READY to first offer']).toMatchObject({ n: 2, max: 50 });
    expect(waits['First offer to acceptance']).toMatchObject({ n: 2, max: 10 });
    expect(waits['Acceptance to pickup']).toMatchObject({ n: 2, max: 170 });
    expect(waits['Pickup to delivery']).toMatchObject({ n: 2, max: 100 });
    expect(waits['Creation to delivery']).toMatchObject({ n: 2, max: 300 });
    expect(pickupWaits(past.orders)).toEqual([
      { id: 'a', wait_ms: 170, overtaken: 1 },
      { id: 'b', wait_ms: 20, overtaken: 0 },
    ]);
  });

  it('measures only the time in which every slot was taken', () => {
    const full = fullPeriods(past.slots, 2);
    expect(full).toEqual([{ from: 90, to: 180 }]);
    expect(overlap(100, 500, full)).toBe(80);
    expect(overlap(0, 90, full)).toBe(0);
    expect(fullPeriods([{ from: 1, to: null }], 1)).toEqual([
      { from: 1, to: Infinity },
    ]);
    // Reusing a slot at the same instant keeps the period in two parts.
    expect(
      fullPeriods(
        [
          { from: 0, to: 5 },
          { from: 5, to: 9 },
        ],
        1,
      ),
    ).toEqual([
      { from: 0, to: 5 },
      { from: 5, to: 9 },
    ]);
  });
});
