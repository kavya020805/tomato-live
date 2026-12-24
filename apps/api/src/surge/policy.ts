export const levels = ['NORMAL', 'ELEVATED', 'HIGH', 'CRITICAL'] as const;
export type Level = (typeof levels)[number];
export const maxAgeMs = 6000;
export const policyVersion = 'grid-v1';

export function available(capacity: number, occupied: number) {
  if (
    !Number.isSafeInteger(capacity) ||
    capacity < 1 ||
    !Number.isSafeInteger(occupied) ||
    occupied < 0
  )
    throw new RangeError('Invalid rider capacity');
  return Math.max(0, capacity - occupied);
}

export function pressure(waiting: number, slots: number) {
  if (
    !Number.isSafeInteger(waiting) ||
    waiting < 0 ||
    !Number.isSafeInteger(slots) ||
    slots < 0
  )
    throw new RangeError('Invalid pressure inputs');
  const ratio = waiting / Math.max(1, slots);
  const level: Level =
    waiting < 2 || ratio < 1
      ? 'NORMAL'
      : ratio < 2
        ? 'ELEVATED'
        : ratio < 4
          ? 'HIGH'
          : 'CRITICAL';
  const no_supply = slots === 0;
  const priority_boost_seconds = no_supply
    ? 0
    : { NORMAL: 0, ELEVATED: 5, HIGH: 15, CRITICAL: 30 }[level];
  return { pressure_ratio: ratio, level, no_supply, priority_boost_seconds };
}

type Point = { lat: number; lng: number };
export type Waiting = Point & { id: string; due: boolean; seconds: number };
export type Rider = Point & { capacity: number; occupied: number };

// Earth-centred kilometre cubes avoid longitude seams and polar singularities.
function project({ lat, lng }: Point) {
  if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180))
    throw new RangeError('Invalid position');
  const phi = (lat * Math.PI) / 180;
  const theta = ((lng === 180 ? -180 : lng) * Math.PI) / 180;
  const r = 6371 * Math.cos(phi);
  const x = r * Math.cos(theta),
    y = r * Math.sin(theta),
    z = 6371 * Math.sin(phi);
  const cell = [Math.floor(x), Math.floor(y), Math.floor(z)] as const;
  return { x, y, z, cell, id: cell.join(':') };
}

export function aggregate(waiting: Waiting[], riders: Rider[]) {
  const buckets = new Map<
    string,
    { x: number; y: number; z: number; slots: number }[]
  >();
  let unique_available_slots = 0;
  for (const rider of riders) {
    const { id, x, y, z } = project(rider);
    const slots = available(rider.capacity, rider.occupied);
    unique_available_slots += slots;
    const bucket = buckets.get(id) ?? [];
    bucket.push({ x, y, z, slots });
    buckets.set(id, bucket);
  }
  const priority = new Map<string, number>();
  const zones = Array.from(
    Map.groupBy(waiting, (order) => project(order).id),
    ([zone_id, orders]) => {
      const [a, b, c] = project(orders[0]!).cell;
      let online_riders = 0,
        effective_available_slots = 0;
      // Every point within 2 km of the cube centre lies in these 125 cubes.
      for (let i = a - 2; i <= a + 2; i++)
        for (let j = b - 2; j <= b + 2; j++)
          for (let k = c - 2; k <= c + 2; k++) {
            const nearby = buckets.get([i, j, k].join(':'));
            if (!nearby) continue;
            for (const rider of nearby) {
              if (
                Math.hypot(
                  rider.x - a - 0.5,
                  rider.y - b - 0.5,
                  rider.z - c - 0.5,
                ) > 2
              )
                continue;
              online_riders++;
              effective_available_slots += rider.slots;
            }
          }
      const metrics = pressure(orders.length, effective_available_slots);
      let oldest_wait_seconds = 0,
        due_orders = 0;
      for (const order of orders) {
        if (!Number.isFinite(order.seconds) || order.seconds < 0)
          throw new RangeError('Invalid waiting time');
        oldest_wait_seconds = Math.max(oldest_wait_seconds, order.seconds);
        if (order.due) due_orders++;
        if (metrics.priority_boost_seconds)
          priority.set(order.id, metrics.priority_boost_seconds);
      }
      return {
        zone_id,
        waiting_orders: orders.length,
        due_orders,
        online_riders,
        effective_available_slots,
        oldest_wait_seconds,
        ...metrics,
      };
    },
  ).sort((a, b) =>
    a.zone_id < b.zone_id ? -1 : a.zone_id > b.zone_id ? 1 : 0,
  );
  return {
    zones,
    priority,
    total_waiting_orders: waiting.length,
    online_riders: riders.length,
    unique_available_slots,
  };
}

export type Snapshot = ReturnType<typeof aggregate> & {
  as_of: Date;
  started: number;
};
export function fresh(snapshot: Snapshot | undefined, now = performance.now()) {
  if (!snapshot) return;
  const age = now - snapshot.started;
  if (age >= 0 && age < maxAgeMs) return snapshot;
}
