import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { sql } from 'kysely';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { issueToken } from '../src/identity/auth.ts';
import type { answer } from '../src/support/answer.ts';
import { testEnv } from '../test/support/config.ts';
import { sign } from '../test/support/payment.ts';
import { openTracking } from '../test/support/sse.ts';
import {
  apis,
  docker,
  start,
  finish,
  urls,
  until,
  type Db,
} from './bench-stack.ts';
import {
  request,
  provision,
  transition,
  checkout,
  poll,
  riderPath,
  near,
} from './reliability-http.ts';

const errors: Record<string, number> = {};
const examples: unknown[] = [];
const report: Record<string, unknown> = { errors, examples };
function stats(values: number[]) {
  values.sort((a, b) => a - b);
  const p = (n: number) =>
    Number(values[Math.ceil((values.length * n) / 100) - 1]!.toFixed(2));
  return { success: values.length, p50: p(50), p95: p(95), p99: p(99) };
}
async function verify(db: Db) {
  const { customers, restaurants, riders } = await provision(2, 1, 2);
  const buyer = customers[0]!,
    store = restaurants[0]!,
    rider = riders[0]!;
  const create = async () =>
    (
      await request<{ id: string }>(
        '/api/orders',
        buyer,
        { restaurant_id: store.id, total: 100 },
        { headers: { 'idempotency-key': randomUUID() } },
      )
    ).id;
  const id = await create();
  const path = '/api/support/ask';
  const ask = (order_id: string, question: string) =>
    request<ReturnType<typeof answer>>(path, buyer, { order_id, question });
  async function record(question: string, stage: string) {
    const result = await ask(id, question);
    assert.equal(result.eta.stage, stage);
    examples.push([result.status, stage, result.answer]);
  }
  const where = 'Where is my order?',
    why = 'Why is it late?',
    eta = 'When will it arrive?';
  await record(where, 'AWAITING_PAYMENT');
  const event = {
    id: randomUUID(),
    type: 'payment.succeeded',
    data: { order_id: id, amount: 100 },
  };
  await request('/api/payments/webhook', undefined, event, {
    headers: { 'x-signature': sign(Buffer.from(JSON.stringify(event))) },
  });
  await record('Has payment succeeded?', 'AWAITING_ACCEPTANCE');
  await transition(id, store, 'ACCEPTED');
  await record(where, 'PREPARING');
  await transition(id, store, 'READY');
  await record(why, 'AWAITING_RIDER');
  const ping = (lat: number) =>
    request(riderPath(rider) + '/location', rider, { ...near, lat });
  await ping(near.lat);
  await until(async () => (await poll(rider)).offers.length > 0);
  const offer = (await poll(rider)).offers[0]!;
  assert.equal(offer.order_id, id);
  await request(
    riderPath(rider) + '/offers/' + offer.offer_id + '/accept',
    rider,
    {},
  );
  await record(eta, 'TO_RESTAURANT');
  await transition(id, rider, 'PICKED_UP');
  await ping(near.lat + 0.0002);
  await record(where, 'TO_CUSTOMER');
  const prep = await checkout(buyer, store);
  await transition(prep, store, 'ACCEPTED');
  const pending = await create();
  const paid = await checkout(buyer, store);
  const ids = [pending, paid, prep, id];
  const questions = [where, why, eta];
  async function sample(name: string, parallel: boolean, tracking: boolean) {
    const latency: number[] = [],
      snapshots: number[] = [];
    let done = false,
      total = 0,
      active = 0,
      samples = 0;
    const monitor = (async () => {
      do {
        const { rows } = await sql<{
          total: number;
          active: number;
        }>`SELECT count(*)::int total,count(*) filter(where state='active')::int active FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND application_name<>'tomato-tracking' AND backend_type='client backend'`.execute(
          db,
        );
        total = Math.max(total, rows[0]!.total);
        active = Math.max(active, rows[0]!.active);
        samples++;
        await wait(5);
      } while (!done);
    })();
    async function timed(i: number) {
      const start = performance.now();
      const result = await ask(ids[i % 4]!, questions[i % 3]!);
      assert.equal(result.order_id, ids[i % 4]);
      latency.push(performance.now() - start);
    }
    async function streams() {
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        const stream = await openTracking(urls[i % 2]!, id, buyer.token);
        try {
          assert.equal((await stream.next())?.event, 'snapshot');
          snapshots.push(performance.now() - start);
        } finally {
          stream.close();
        }
      }
    }
    try {
      if (parallel)
        await Promise.all([
          streams(),
          ...Array.from({ length: 100 }, (_, i) => timed(i)),
        ]);
      else if (tracking) await streams();
      else for (let i = 0; i < 100; i++) await timed(i);
    } finally {
      done = true;
      await monitor;
    }
    report[name] = {
      support: latency.length ? stats(latency) : undefined,
      tracking: snapshots.length ? stats(snapshots) : undefined,
      total,
      active,
      samples,
    };
  }
  await sample('sequential', false, false);
  await sample('baseline', false, true);
  await sample('concurrent', true, true);
  await transition(id, rider, 'DELIVERED');
  await record('Was it delivered?', 'DELIVERED');
  const denied = await fetch(urls[0] + path, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + customers[1]!.token,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ order_id: id, question: where }),
  });
  assert.equal(denied.status, 404);
  await denied.body?.cancel();
  report.foreign = denied.status;
  // Age one isolated paid stage after the performance trials.
  await sql`UPDATE payment_events SET processed_at=statement_timestamp()-interval '95 seconds' WHERE order_id=${paid}`.execute(
    db,
  );
  const delayed = await ask(paid, why);
  assert.equal(delayed.delay.code, 'RESTAURANT_ACCEPTANCE_DELAY');
  examples.push([delayed.status, delayed.delay.code, delayed.answer]);
  const admin = { id: randomUUID(), role: 'ADMIN' } as const;
  await db
    .insertInto('actors')
    .values({ ...admin, eval_batch_id: null })
    .execute();
  const issuer = createApp(loadConfig({ ...testEnv, LOG_LEVEL: 'silent' }));
  try {
    await issuer.ready();
    const ops = await request<{ items: { order_id: string; code: string }[] }>(
      '/api/admin/delays?code=' + delayed.delay.code,
      { ...admin, token: issueToken(issuer.jwt, admin) },
      undefined,
      { get: true },
    );
    assert.equal(ops.items[0]?.order_id, paid);
    report.admin = ops.items[0]?.code;
    const marker = randomUUID();
    await ask(paid, 'Where is my order? ' + marker);
    for (const api of apis) {
      const logs = docker('logs', api);
      assert.ok(
        logs.length > 0 &&
          !logs.includes(marker) &&
          !logs.includes(buyer.token),
      );
    }
    report.logsChecked = true;
  } finally {
    await issuer.close();
  }
}
let database: Db | undefined;
try {
  database = await start();
  await verify(database);
} catch (error) {
  errors.workflow = 1;
  console.error(
    error instanceof Error
      ? error.stack
          ?.split('\n')
          .filter((l) => l.includes('support-bench.ts'))
          .join('\n')
      : 'Failed',
  );
} finally {
  await database?.destroy();
  finish(report, errors);
}
