import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { sql } from 'kysely';
import { seedDemoAccounts } from '../src/identity/demo-accounts.ts';
import { batch, type Actor, type Db } from './bench-stack.ts';
import {
  checkout,
  near,
  poll,
  provision,
  request,
  riderPath,
  transition,
  type Offer,
} from './reliability-http.ts';

function plan(seed: number) {
  const values = Array.from({ length: 300 }, (_, i) => i);
  for (let i = values.length - 1; i > 0; i--) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const j = Math.floor((seed / 2 ** 32) * (i + 1));
    [values[i], values[j]] = [values[j]!, values[i]!];
  }
  return values;
}
async function administrator(db: Db) {
  const password = () => randomBytes(24).toString('hex');
  const secret = password();
  await seedDemoAccounts(db, {
    DEMO_CUSTOMER_PASSWORD: password(),
    DEMO_RESTAURANT_PASSWORD: password(),
    DEMO_RIDER_PASSWORD: password(),
    DEMO_ADMIN_PASSWORD: secret,
  });
  const login = await request<{ actor: { id: string }; access_token: string }>(
    '/api/auth/login',
    undefined,
    { login: 'demo-admin', password: secret },
  );
  return { id: login.actor.id, token: login.access_token };
}
export async function mixed(
  db: Db,
  seed: number,
  report: Record<string, unknown>,
) {
  const admin = await administrator(db);
  const distant = { ...near, lat: near.lat + 0.12 };
  const a = await provision(70, 7, 235),
    b = await provision(30, 3, 65, distant);
  const riders = [...a.riders, ...b.riders];
  const ranks = plan(seed);
  const stats = {
    created: 0,
    delivered: 0,
    cancelled: 0,
    pings: 0,
    duplicateAccepts: 0,
    delayed: 0,
    ignored: 0,
    offline: 0,
    resumed: 0,
    peakSessions: 0,
    peakLockWaiters: 0,
  };
  report.scenario = stats;
  const jobs = new Map<string, { rank: number; buyer: Actor }>();
  const ignored = new Set<string>();
  const skipped = new Map<string, Set<string>>();
  const done = new Set<string>();
  const silent = [a.riders[seed % 70]!, b.riders[seed % 30]!];
  let step = 0;
  async function ping(pause: boolean) {
    await batch(riders, async (r, i) => {
      if (pause && silent.includes(r)) return;
      const angle = i * 0.37 + step * 0.08;
      const center = i < 70 ? near : distant;
      await request(riderPath(r) + '/location', r, {
        lat: center.lat + 0.006 * Math.sin(angle),
        lng: center.lng + 0.006 * Math.cos(angle),
      });
      stats.pings++;
    });
    step++;
  }
  await ping(false);
  const begin = performance.now();
  const elapsed = () => performance.now() - begin;
  const observe = async () => {
    const {
      rows: [sample],
    } = await sql<{ sessions: number; locks: number; offline: number }>`
    SELECT count(*)::int AS sessions,count(*) FILTER(WHERE wait_event_type='Lock')::int AS locks,
    (SELECT count(*)::int FROM rider_locations WHERE rider_id=ANY(${silent.map((r) => r.id)}::uuid[])
      AND received_at<=statement_timestamp()-interval '60 seconds') AS offline
    FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`.execute(
      db,
    );
    stats.peakSessions = Math.max(stats.peakSessions, sample!.sessions);
    stats.peakLockWaiters = Math.max(stats.peakLockWaiters, sample!.locks);
    if (sample!.offline === 2) stats.offline = 2;
  };
  let movementError = false;
  let moving = Promise.resolve();
  const timer = setInterval(() => {
    if (elapsed() >= 110000 || movementError) return;
    moving = moving
      .then(async () => {
        await observe();
        await ping(stats.offline !== 2);
        if (stats.offline === 2) stats.resumed = 2;
      })
      .catch(() => {
        movementError = true;
      });
  }, 5000);

  async function handle(r: Actor, o: Offer) {
    const { order_id: id, offer_id } = o;
    const job = jobs.get(id);
    if (!job || done.has(id)) throw new Error('Unknown or repeated order');
    const { rank, buyer } = job;
    const prior = skipped.get(id) ?? new Set<string>();
    if (ignored.has(offer_id)) return;
    if (prior.has(r.id)) throw new Error('Skipped eligible alternative');
    if (prior.size < (rank === 10 ? 2 : rank < 14 ? 1 : 0)) {
      prior.add(r.id);
      skipped.set(id, prior);
      ignored.add(offer_id);
      stats.ignored++;
      return;
    }
    if (rank % 13 === 0) {
      await wait(350);
      stats.delayed++;
    }
    const accept = () =>
      request<Offer & { rider_id: string; status: string }>(
        riderPath(r) + '/offers/' + offer_id + '/accept',
        r,
      );
    const duplicate = rank % 11 === 0;
    if (duplicate) stats.duplicateAccepts++;
    const results = await Promise.all(
      duplicate ? [accept(), accept()] : [accept()],
    );
    if (
      results.some(
        (x) =>
          x.order_id !== id ||
          x.offer_id !== offer_id ||
          x.rider_id !== r.id ||
          x.status !== 'ACCEPTED',
      )
    )
      throw new Error('Assignment mismatch');
    if (rank < 20) {
      await transition(id, admin, 'CANCELLED');
      stats.cancelled++;
    } else {
      if (rank % 17 === 0)
        await transition(id, buyer, 'CANCELLED', {
          reject: 'INVALID_ORDER_TRANSITION',
        });
      await transition(id, r, 'PICKED_UP');
      if (rank % 19 === 0)
        await transition(id, r, 'PICKED_UP', {
          reject: 'INVALID_ORDER_TRANSITION',
        });
      await transition(id, r, 'DELIVERED');
      stats.delivered++;
    }
    done.add(id);
  }
  try {
    await batch([...a.customers, ...b.customers], async (buyer, i) => {
      if (elapsed() >= 110000) throw new Error('Checkout window elapsed');
      const stores = i < 235 ? a.restaurants : b.restaurants;
      const store = stores[i % stores.length]!,
        rank = ranks[i]!;
      const id = await checkout(buyer, store, rank % 10 === 0);
      stats.created++;
      if (rank < 10) {
        await transition(id, buyer, 'CANCELLED');
        stats.cancelled++;
        done.add(id);
        return;
      }
      jobs.set(id, { rank, buyer });
      await transition(id, store, 'ACCEPTED');
      await transition(id, store, 'READY');
    });
    while (elapsed() < 110000 && (done.size < 300 || stats.resumed !== 2)) {
      if (movementError) throw new Error('Movement interrupted');
      await observe();
      if (done.size < 300)
        await batch(riders, async (r) => {
          for (const o of (await poll(r)).offers) await handle(r, o);
        });
      await wait(done.size < 295 ? 200 : 900);
    }
  } finally {
    clearInterval(timer);
    await moving;
  }
  if (
    movementError ||
    stats.resumed !== 2 ||
    stats.ignored !== 5 ||
    stats.delivered !== 280 ||
    stats.cancelled !== 20 ||
    done.size !== 300
  )
    throw new Error('Incomplete scenario');
}
