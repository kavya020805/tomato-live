import { describe, expect, it } from 'vitest';
import {
  pileUp,
  placeLabels,
  separate,
  type Label,
  type Spot,
} from '../src/map/layout.ts';

const gap = (a: Spot, b: Spot) => Math.hypot(a.x - b.x, a.y - b.y);

describe('marker layout', () => {
  it('moves overlapping markers apart and leaves the others alone', () => {
    const bodies = [
      { key: 'R001', x: 100, y: 100, radius: 9 },
      { key: 'R002', x: 100, y: 100, radius: 9 },
      { key: 'R003', x: 104, y: 101, radius: 9 },
      { key: 'R004', x: 300, y: 300, radius: 9 },
    ];
    const spots = separate(bodies);
    const at = (key: string) => spots.get(key)!;
    expect(gap(at('R001'), at('R002'))).toBeGreaterThan(14);
    expect(gap(at('R001'), at('R003'))).toBeGreaterThan(14);
    expect(at('R004')).toEqual({ x: 300, y: 300 });
    expect(separate(bodies)).toEqual(spots);
    for (const body of bodies)
      expect(gap(at(body.key), body)).toBeLessThanOrEqual(26.001);
  });

  it('never moves a fixed place', () => {
    const spots = separate([
      { key: 'place', x: 50, y: 50, radius: 12, fixed: true },
      { key: 'rider', x: 52, y: 50, radius: 11 },
    ]);
    expect(spots.get('place')).toEqual({ x: 50, y: 50 });
    expect(gap(spots.get('place')!, spots.get('rider')!)).toBeGreaterThan(22);
  });

  it('slides a passing rider around the others', () => {
    let last: Spot | null = null;
    for (let x = 0; x <= 80; x += 1) {
      const spot = separate([
        { key: 'still', x: 40, y: 40, radius: 9 },
        { key: 'passing', x, y: 46, radius: 9 },
      ]).get('passing')!;
      if (last) expect(gap(spot, last)).toBeLessThan(9);
      last = spot;
    }
  });

  it('counts a crowd and keeps small groups', () => {
    const crowd = [1, 2, 3, 4].map((i) => ({ key: `R${i}`, x: i, y: 0 }));
    expect(pileUp([...crowd, { key: 'far', x: 90, y: 0 }])).toEqual([
      { keys: ['R1', 'R2', 'R3', 'R4'], x: 2.5, y: 0 },
    ]);
    expect(pileUp(crowd.slice(1))).toEqual([]);
  });

  it('finds free places for labels, or drops the less important', () => {
    const label = (key: string, at: Spot, required: boolean): Label => ({
      key,
      text: key,
      width: 40,
      size: 11,
      at,
      gap: 14,
      required,
    });
    const screen = { width: 400, height: 400 };
    const same = { x: 200, y: 200 };
    const placed = placeLabels(
      [1, 2, 3, 4, 5].map((i) => label(`L${i}`, same, i < 3)),
      [],
      screen,
    );
    expect(placed.map(({ align }) => align)).toEqual([
      'left',
      'right',
      'center',
      'center',
    ]);
    const zone = { ...label('Z', same, true), area: true };
    expect(placeLabels([zone], [], screen)[0]).toMatchObject({
      ...same,
      align: 'center',
    });
    const edge = placeLabels(
      [label('E', { x: 390, y: 200 }, true)],
      [],
      screen,
    );
    expect(edge[0]!.align).toBe('right');
  });
});
