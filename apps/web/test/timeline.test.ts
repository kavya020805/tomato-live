import { describe, expect, it } from 'vitest';
import {
  batchPhase,
  findMoments,
  itineraryOf,
  loadSeries,
  peakPressure,
  stageOf,
  stopDoneAt,
  summarize,
} from '../src/replay/selectors.ts';
import { applyEvents, initialState } from '../src/replay/state.ts';
import { Timeline } from '../src/replay/timeline.ts';
import { metersBetween } from '../src/replay/tracks.ts';
import { parseReplay } from '../src/replay/validate.ts';
import { readDemo, smallRecording } from './fixture.ts';

const demo = new Timeline(parseReplay(readDemo()).document);
const small = () => new Timeline(parseReplay(smallRecording()).document);

describe('state reconstruction', () => {
  it('matches a replay from the start at every kind of jump', () => {
    const fromStart = (time: number) =>
      applyEvents(
        initialState(demo.document),
        demo.events,
        0,
        demo.eventCountAt(time),
      );
    const jumps = [
      0, 19_936, 19_935, 66_000, 898_751, 450_000, 451_000, 30_000, 135_761, 0,
      898_750, 898_751,
    ];
    for (const time of jumps)
      expect(demo.stateAt(time)).toEqual(fromStart(time));
  });

  it('is the same after seeking back and forth', () => {
    const before = demo.stateAt(200_000);
    demo.stateAt(890_000);
    demo.stateAt(5_000);
    expect(demo.stateAt(200_000)).toEqual(before);
  });

  it('keeps the object while nothing is recorded in between', () => {
    const timeline = small();
    expect(timeline.stateAt(30_000)).toBe(timeline.stateAt(40_000));
    expect(timeline.stateAt(60_000)).not.toBe(timeline.stateAt(59_999));
  });

  it('walks through the lifecycle without guessing payment or assignment', () => {
    const timeline = small();
    const order = (time: number, alias = 'O001') =>
      timeline.stateAt(time).orders.get(alias)!;
    expect(stageOf(order(999))).toBeNull();
    expect(order(1000).paidAt).toBeNull();
    expect(order(90_000, 'O002').paidAt).toBeNull();
    expect(stageOf(order(1200))).toBe('kitchen');
    expect(stageOf(order(4000))).toBe('waiting');
    expect(order(4000).offer?.rider).toBe('R001');
    expect(order(4000).rider).toBeNull();
    expect(stageOf(order(5000))).toBe('assigned');
    expect(order(5000).rider).toBe('R001');
    expect(stageOf(order(20_000))).toBe('onway');
    expect(stageOf(order(90_000))).toBe('delivered');
  });

  it('frees the rider when an order is cancelled', () => {
    const recording = smallRecording();
    recording.events.splice(-3, 2, {
      evidence: 'observed',
      t_ms: 50_000,
      type: 'order_cancelled',
      order: 'O002',
    } as never);
    const state = new Timeline(parseReplay(recording).document).stateAt(50_000);
    expect(stageOf(state.orders.get('O002')!)).toBe('cancelled');
    expect(state.riders.get('R001')).toMatchObject({
      active: ['O001'],
      delivered: [],
      batchId: null,
    });
  });
});

describe('shared routes', () => {
  it('recognises the batch and removes completed stops', () => {
    const timeline = small();
    const stops = (time: number) =>
      itineraryOf('R001', timeline.stateAt(time))
        .map((s) => `${s.number ?? '-'}${s.type[0]}${s.order}`)
        .join(' ');
    const planned = '1PO001 2PO002 3DO002 4DO001';
    expect(stops(5000)).toBe('1PO001 2DO001');
    expect(stops(8000)).toBe('-PO001 -DO001 -PO002 -DO002');
    expect(stops(8001)).toBe(planned);
    expect(stops(20_000)).toBe('2PO002 3DO002 4DO001');
    expect(stops(60_000)).toBe('2DO001');
    expect(stops(90_000)).toBe('');
    expect(stops(8001)).toBe(planned);
  });

  it('keeps finished batches with the time of every stop', () => {
    const timeline = small();
    const phase = (time: number) => {
      const state = timeline.stateAt(time);
      return batchPhase([...state.batches.values()][0]!, state);
    };
    expect([phase(8001), phase(60_000), phase(90_000)]).toEqual([
      'active',
      'finishing',
      'complete',
    ]);
    const state = timeline.stateAt(100_000);
    const [batch] = state.batches.values();
    expect(batch!.stops.map((stop) => stopDoneAt(stop, state))).toEqual([
      20_000, 25_000, 60_000, 90_000,
    ]);
  });

  it('replaces a revised route instead of counting it twice', () => {
    const recording = smallRecording();
    const index = recording.events.findIndex(
      ({ type }) => type === 'route_confirmed',
    );
    const revised = structuredClone(recording.events[index]!) as never as {
      t_ms: number;
      detail: { version: number };
    };
    revised.t_ms = 8500;
    revised.detail.version = 2;
    recording.events.splice(index + 1, 0, revised as never);
    const { batches } = new Timeline(parseReplay(recording).document).stateAt(
      8500,
    );
    expect([...batches.values()]).toMatchObject([
      { version: 2, confirmedAt: 8001 },
    ]);
  });

  it('finds as many batches as the recording reports', () => {
    const { batches, firstBatch, opening } = findMoments(demo);
    expect(batches).toHaveLength(demo.document.metrics.confirmed_batches);
    expect(firstBatch?.at).toBe(
      demo.events.find(({ type }) => type === 'route_confirmed')?.t_ms,
    );
    expect(opening).toBe(firstBatch?.at);
  });

  it('opens without a batch when there is none', () => {
    const recording = smallRecording();
    recording.events = recording.events.filter(
      ({ type }) => type !== 'route_confirmed',
    );
    const moments = findMoments(new Timeline(parseReplay(recording).document));
    expect(moments).toEqual({ batches: [], firstBatch: null, opening: 5000 });
  });
});

describe('summary', () => {
  it('ends at the recorded totals and in terminal states only', () => {
    const { metrics } = demo.document;
    const end = summarize(demo.stateAt(demo.duration));
    expect(end).toMatchObject({
      placed: metrics.orders,
      active: 0,
      activeBatches: 0,
      workingRiders: 0,
      stages: { delivered: metrics.delivered, cancelled: metrics.cancelled },
    });
    for (const order of demo.document.orders)
      expect(
        stageOf(demo.stateAt(demo.duration).orders.get(order.alias)!),
      ).toBe(order.outcome.toLowerCase());
  });

  it('never shows later deliveries early', () => {
    for (let time = 0; time <= demo.duration; time += 45_000) {
      const recorded = demo.events.filter(
        ({ type, t_ms }) => type === 'order_delivered' && t_ms <= time,
      ).length;
      expect(summarize(demo.stateAt(time)).stages.delivered).toBe(recorded);
    }
  });

  it('never assigns more than the recorded rider capacity', () => {
    for (const { t_ms } of demo.events)
      for (const rider of demo.stateAt(t_ms).riders.values())
        expect(rider.active.length).toBeLessThanOrEqual(
          demo.document.scenario.rider_capacity,
        );
  });

  it('reports the worst recorded pressure level with its zones', () => {
    const timeline = small();
    expect(summarize(timeline.stateAt(4000)).pressure.level).toBeNull();
    expect(summarize(timeline.stateAt(4500)).pressure).toEqual({
      level: 'HIGH',
      zones: 1,
    });
    expect(peakPressure(timeline)).toEqual({ waiting: 1, freeSlots: 4 });
  });

  it('samples load from the same state', () => {
    const series = loadSeries(small(), 100);
    expect(series).toHaveLength(101);
    expect(series[4]).toEqual({ t: 4000, active: 2, waiting: 1 });
    expect(series.at(-1)).toEqual({ t: 100_000, active: 0, waiting: 0 });
  });
});

describe('rider positions', () => {
  it('interpolates between two reports and points along the movement', () => {
    const middle = small().positionOf('R001', 3500);
    expect(middle.lng).toBeCloseTo(72.0005, 8);
    expect(middle).toMatchObject({ lat: 23, moving: true, reportedAt: 1000 });
    expect(middle.bearing).toBeCloseTo(90, 1);
  });

  it('steps from report to report when smoothing is off', () => {
    const timeline = small();
    expect(timeline.positionOf('R001', 5999, false).lng).toBe(72);
    expect(timeline.positionOf('R001', 6000, false).lng).toBe(72.001);
  });

  it('keeps a silent rider still until the last interval', () => {
    const timeline = small();
    expect(timeline.positionOf('R001', 40_999)).toMatchObject({
      lng: 72.001,
      moving: false,
      bearing: null,
    });
    expect(timeline.positionOf('R001', 43_500).lng).toBeCloseTo(72.006, 8);
  });

  it('keeps riders at the start before and at the last report after', () => {
    const timeline = small();
    expect(timeline.positionOf('R002', 80_000)).toMatchObject({
      lng: 72.05,
      moving: false,
      reportedAt: null,
    });
    expect(timeline.positionOf('R001', 99_000)).toMatchObject({
      lng: 72.011,
      moving: false,
      bearing: null,
    });
  });

  it('passes through every recorded report and never jumps', () => {
    for (const [alias, track] of demo.tracks) {
      for (const [index, time] of track.times.entries())
        expect(demo.positionOf(alias, time)).toMatchObject({
          lat: track.lats[index],
          lng: track.lngs[index],
        });
      let last = demo.positionOf(alias, 0);
      for (let time = 100; time < demo.duration; time += 100) {
        const next = demo.positionOf(alias, time);
        expect(metersBetween(last, next)).toBeLessThan(20);
        last = next;
      }
    }
  });
});
