import { describe, expect, it } from 'vitest';
import {
  legsOf,
  movingScene,
  Places,
  placeScene,
  type Layers,
} from '../src/map/scene.ts';
import { focusOf, type Selection } from '../src/replay/selection.ts';
import { Timeline } from '../src/replay/timeline.ts';
import { parseReplay } from '../src/replay/validate.ts';
import { smallRecording } from './fixture.ts';

const timeline = new Timeline(parseReplay(smallRecording()).document);
const places = new Places(timeline);
const all: Layers = {
  restaurants: true,
  destinations: true,
  idleRiders: true,
  sharedRoutes: true,
};
const batchId = 'R001:O001+O002';

const sceneAt = (
  time: number,
  selection: Selection | null = null,
  layers = all,
) => {
  const state = timeline.stateAt(time);
  const focus = focusOf(selection, state);
  return {
    focus,
    ...placeScene(state, focus, places, layers),
    ...movingScene(timeline, state, time, focus, places, layers, true),
  };
};

const outline = ({ stops }: ReturnType<typeof sceneAt>) =>
  stops.map((stop) => `${stop.kind} ${stop.number} ${stop.label}`);

describe('map scene', () => {
  it('shows only orders that exist and are not finished', () => {
    const orders = (time: number) =>
      sceneAt(time).destinations.map(({ order }) => order);
    expect(orders(500)).toEqual([]);
    expect(orders(1500)).toEqual(['O001']);
    expect(orders(30_000)).toEqual(['O001', 'O002']);
    expect(orders(60_000)).toEqual(['O001']);
    expect(orders(100_000)).toEqual([]);
  });

  it('counts orders that wait at a restaurant', () => {
    const waiting = (time: number) => sceneAt(time).restaurants[0]!.waiting;
    expect([waiting(2500), waiting(4000), waiting(5000)]).toEqual([0, 1, 0]);
  });

  it('joins two collections at one kitchen and drops finished stops', () => {
    const selection: Selection = { kind: 'batch', id: batchId };
    expect(outline(sceneAt(9000, selection))).toEqual([
      'pickup 1·2 S001 · O001 + O002',
      'delivery 3 O002',
      'delivery 4 O001',
    ]);
    expect(outline(sceneAt(20_000, selection))).toEqual([
      'pickup 2 S001 · O002',
      'delivery 3 O002',
      'delivery 4 O001',
    ]);
    expect(outline(sceneAt(60_000, selection))).toEqual([
      'delivery 4 O001',
      'delivered  O002',
    ]);
    expect(outline(sceneAt(90_000, selection))).toEqual([
      'delivered  O001',
      'delivered  O002',
    ]);
  });

  it('does not invent a rider or a route for an offered order', () => {
    const { focus, legs } = sceneAt(4000, { kind: 'order', id: 'O001' });
    expect(focus).toMatchObject({ rider: null, orders: ['O001'] });
    expect(legs).toHaveLength(1);
    expect(sceneAt(500, { kind: 'order', id: 'O001' }).focus).toBeNull();
    expect(sceneAt(8000, { kind: 'batch', id: batchId }).focus).toBeNull();
  });

  it('shows all stops of a shared route for either order', () => {
    for (const id of ['O001', 'O002'])
      expect(sceneAt(9000, { kind: 'order', id }).focus?.stops).toHaveLength(4);
    // Accepted, but the shared route is confirmed one millisecond later.
    expect(sceneAt(8000, { kind: 'order', id: 'O002' }).focus?.stops).toEqual([
      { order: 'O002', type: 'PICKUP', number: 1 },
      { order: 'O002', type: 'DELIVERY', number: 2 },
    ]);
  });

  it('chains numbered stops and keeps separate orders apart', () => {
    const rider = { lat: 23, lng: 72 };
    const stops = focusOf(
      { kind: 'rider', id: 'R001' },
      timeline.stateAt(8000),
    )!.stops;
    const restaurant = places.restaurants.get('S001');
    expect(legsOf(stops, rider, places).map(({ from }) => from)).toEqual([
      rider,
      restaurant,
      rider,
      restaurant,
    ]);
    const chained = sceneAt(9000).legs;
    for (const [index, leg] of chained.entries())
      if (index) expect(leg.from).toBe(chained[index - 1]!.to);
  });

  it('hides layers but never the selected rider', () => {
    const none: Layers = {
      restaurants: false,
      destinations: false,
      idleRiders: false,
      sharedRoutes: false,
    };
    expect(sceneAt(9000, null, none)).toMatchObject({
      restaurants: [],
      destinations: [],
      legs: [],
      riders: [{ alias: 'R001', working: true, shared: true }],
    });
    const { riders } = sceneAt(95_000, { kind: 'rider', id: 'R002' }, none);
    expect(riders).toMatchObject([{ alias: 'R002', selected: true }]);
  });
});
