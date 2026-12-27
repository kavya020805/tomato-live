import { describe, expect, it } from 'vitest';
import { parseCommand } from '../../scripts/simulator/config.ts';
import {
  createScenario,
  offset,
  patrol,
} from '../../scripts/simulator/scenario.ts';
import { meters } from '../../src/batching/planner.ts';
import { driveRider, type VirtualOrder } from '../support/virtual-rider.ts';

const settings = (overdueSeconds: number) => ({
  timeScale: 4,
  pollMs: 2000,
  gpsSeconds: 5,
  overdueSeconds,
});
const [off, on] = [settings(0), settings(600)];

describe('waiting riders', () => {
  const home = { lat: 23, lng: 72 };
  const work: VirtualOrder[] = [
    {
      alias: 'late',
      offeredAt: 60_000,
      pickup: offset(home, 300, 0),
      delivery: offset(home, 300, 80),
    },
  ];

  it('park at home unless the run asks them to patrol', async () => {
    const ride = await driveRider(on, home, work);
    expect(ride.metrics.get('meters.patrol')).toBe(0);
  });

  it('patrol near home and still take the first offer', async () => {
    const cruising = { ...on, seed: 17, patrolMeters: 200 };
    const ride = await driveRider(cruising, home, work);
    // A minute of cruising is far more than GPS noise.
    expect(ride.metrics.get('meters.patrol')).toBeGreaterThan(200);
    expect(ride.activity.meters).toBeGreaterThan(200);
    expect(ride.at('late', 'assigned')).toBeLessThan(63_000);
    expect(ride.finishedAt).toBeGreaterThan(ride.at('late', 'assigned'));
    const again = await driveRider(cruising, home, work);
    expect(again.finishedAt).toBe(ride.finishedAt);

    const next = patrol(17, 3, home, 200);
    for (let i = 0; i < 50; i++) {
      const distance = meters(home, next());
      expect(distance).toBeGreaterThan(95);
      expect(distance).toBeLessThan(205);
    }
  });
});

describe('pickup fairness', () => {
  it('shortens the longest wait of the Phase 11A competition run', async () => {
    // R019 held O247 and O072, then accepted the closer O294. O072 waited 694
    // seconds. Seed 17 rebuilds the same places. Times are from that timeline.
    const command = parseCommand(['--profile', 'competition', '--seed', '17']);
    if (command.kind !== 'run') throw new Error('Expected a run');
    const { orders, restaurants, riders } = createScenario(command.config);
    const recorded = (alias: string, offeredAt: number): VirtualOrder => {
      const { restaurant, delivery } = orders.find((o) => o.alias === alias)!;
      return {
        alias,
        offeredAt,
        delivery,
        pickup: restaurants[restaurant]!.pickup,
      };
    };
    const work = [
      recorded('O247', 0),
      recorded('O072', 0),
      recorded('O294', 134_000),
    ];
    const { home } = riders.find((r) => r.alias === 'R019')!;
    const before = await driveRider(off, home, work);
    const after = await driveRider(on, home, work);
    // The model repeats the recorded wait closely, so the comparison is fair.
    expect(before.pickupWait('O072') / 1000).toBeGreaterThan(670);
    expect(before.pickupWait('O072') / 1000).toBeLessThan(720);
    expect(before.collectedBefore('O072')).toBe(2);
    expect(after.collectedBefore('O072')).toBe(1);
    expect(after.pickupWait('O072')).toBeLessThan(
      before.pickupWait('O072') * 0.6,
    );
  });

  it('stops an endless supply of closer work from starving one pickup', async () => {
    const home = { lat: 23, lng: 72 };
    const far: VirtualOrder = {
      alias: 'far',
      offeredAt: 0,
      pickup: offset(home, 1500, 0),
      delivery: offset(home, 1700, 0),
    };
    const near = Array.from({ length: 20 }, (_, i): VirtualOrder => ({
      alias: `near-${i}`,
      offeredAt: 1,
      pickup: offset(home, -20 * (i % 3), 50),
      delivery: offset(home, -100, 100),
    }));
    const before = await driveRider(off, home, [far, ...near]);
    const after = await driveRider(on, home, [far, ...near]);
    // Nearest-stop riding serves every closer order first.
    expect(before.collectedBefore('far')).toBe(near.length);
    expect(after.collectedBefore('far')).toBeLessThan(near.length / 2);
    // 600 modelled seconds are 150 here. Add one delivery and the ride itself.
    expect(after.pickupWait('far')).toBeLessThan(150_000 + 130_000);
    expect(after.metrics.get('stops.protected')).toBeGreaterThan(0);
    // The same inputs always give the same ride.
    const again = await driveRider(on, home, [far, ...near]);
    expect(again.finishedAt).toBe(after.finishedAt);
  });

  it('leaves ordinary nearby work in nearest-first order', async () => {
    const home = { lat: 23, lng: 72 };
    const work = [300, 100, 200].map((east, i): VirtualOrder => ({
      alias: `o${i}`,
      offeredAt: 0,
      pickup: offset(home, east, 0),
      delivery: offset(home, east, 80),
    }));
    const before = await driveRider(off, home, work);
    const after = await driveRider(on, home, work);
    expect(after.finishedAt).toBe(before.finishedAt);
    expect(after.metrics.get('stops.protected')).toBe(0);
  });
});
