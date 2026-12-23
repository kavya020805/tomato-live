import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import { sign } from '../test/support/payment.ts';
import { openTracking } from '../test/support/sse.ts';

const base = 'https://13.200.89.70';
type Actor = { id: string; token: string };
let phase = 'configuration';

async function request<T = { status: string }>(
  path: string,
  actor?: Actor,
  body?: object | string,
  expected = 200,
  headers: Record<string, string> = {},
) {
  phase = path;
  const response = await fetch(base + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      ...(actor ? { authorization: 'Bearer ' + actor.token } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    ...(body
      ? { body: typeof body === 'string' ? body : JSON.stringify(body) }
      : {}),
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (response.status !== expected) {
    console.error('Unexpected HTTP status', response.status);
    throw new Error();
  }
  return (await response.json()) as T;
}

async function smoke() {
  assert.equal(process.argv[2], '--live');
  assert.notEqual(process.env.NODE_TLS_REJECT_UNAUTHORIZED, '0');
  const name = 'COMPETITION_PAYMENT_WEBHOOK_SECRET';
  const secret =
    process.env[name] ??
    parseEnv(
      readFileSync('.env', 'utf8')
        .split(/\r?\n/)
        .filter((line) => line.startsWith(name + '='))
        .join('\n'),
    )[name];
  assert.ok(secret?.trim());
  const near = { lat: 23.02, lng: 72.57 };
  const actors = await request<{
    riders: Actor[];
    restaurants: Actor[];
    customers: Actor[];
  }>('/api/eval/actors', undefined, {
    riders: 1,
    restaurants: 1,
    customers: 1,
    rider_capacity: 1,
    near,
  });
  const buyer = actors.customers[0]!,
    store = actors.restaurants[0]!,
    rider = actors.riders[0]!;
  const route = '/api/riders/' + rider.id;
  await request(route + '/location', rider, near);
  const key = { 'idempotency-key': randomUUID() };
  const total = 12735;
  const restaurant_id = store.id;
  const created = await request<{ id: string }>(
    '/api/orders',
    buyer,
    { restaurant_id, total },
    201,
    key,
  );
  assert.deepEqual(
    await request('/api/orders', buyer, { total, restaurant_id }, 200, key),
    created,
  );
  const id = created.id;
  assert.match(id, /^[0-9a-f-]{36}$/);
  console.log('GPS and checkout replay passed. Order', id);
  const order = '/api/orders/' + id;
  const change = async (actor: Actor, status: string) => {
    assert.equal(
      (await request(order + '/status', actor, { status })).status,
      status,
    );
  };
  await request(order, undefined, undefined, 401);
  await request(order, rider, undefined, 403);
  await request('/api/orders/' + randomUUID(), buyer, undefined, 404);
  await request(order + '/status', store, { status: 'ACCEPTED' }, 409);
  const body =
    JSON.stringify(
      {
        id: randomUUID(),
        type: 'payment.succeeded',
        data: { order_id: id, amount: total },
      },
      null,
      2,
    ) + '\n';
  const headers = { 'x-signature': sign(Buffer.from(body), undefined, secret) };
  const webhook = '/api/payments/webhook';
  assert.equal(
    (
      await request<{ payment_status: string }>(
        webhook,
        undefined,
        body,
        200,
        headers,
      )
    ).payment_status,
    'SUCCEEDED',
  );
  await request(webhook, undefined, body, 409, headers);
  await change(store, 'ACCEPTED');
  await change(store, 'READY');
  const offers = route + '/offers';
  let offerId: string | undefined;
  for (let i = 0; i < 30 && !offerId; i++) {
    await delay(350);
    const list = await request<{
      offers: { order_id: string; offer_id: string }[];
    }>(offers, rider);
    offerId = list.offers.find((o) => o.order_id === id)?.offer_id;
  }
  assert.ok(offerId);
  await request(offers + '/' + offerId + '/accept', rider, {});
  console.log(
    '401/403/404/409, signed payment, replay rejection and assignment passed',
  );
  phase = 'tracking snapshot';
  const first = await openTracking(base, id, buyer.token);
  const snapshot = await first.next();
  first.close();
  assert.equal(snapshot?.event, 'snapshot');
  assert.ok(snapshot.id);
  assert.equal((snapshot.data.eta as { stage: string }).stage, 'TO_RESTAURANT');
  const stream = await openTracking(base, id, buyer.token, snapshot.id);
  try {
    assert.equal((await stream.next())?.event, 'snapshot');
    phase = 'heartbeat';
    assert.equal((await stream.next(22000))?.event, 'heartbeat');
    const lat = near.lat + 0.0004;
    await request(route + '/location', rider, { ...near, lat });
    const movement = await stream.next();
    assert.equal(movement?.event, 'location');
    assert.equal((movement.data.location as { lat: number }).lat, lat);
    console.log(
      'Tracking snapshot, ETA, cursor reconnect, heartbeat and movement passed',
    );
    const support = await request<{
      status: string;
      mode: string;
      tools_used: string[];
    }>('/api/support/ask', buyer, {
      order_id: id,
      question: 'Where is my order?',
    });
    assert.equal(support.status, 'READY');
    assert.ok(['AI_ASSISTED', 'DETERMINISTIC'].includes(support.mode));
    assert.ok(support.tools_used.length);
    console.log('Support', support.mode, support.tools_used);
    await change(rider, 'PICKED_UP');
    await change(rider, 'DELIVERED');
    phase = 'terminal event';
    for (;;) {
      const frame = await stream.next();
      assert.ok(frame);
      if (frame.event !== 'completed') continue;
      assert.equal(frame.data.status, 'DELIVERED');
      assert.equal(
        (frame.data.eta as { remaining_seconds: number }).remaining_seconds,
        0,
      );
      break;
    }
    assert.equal(await stream.next(), null);
    console.log('Pickup, delivery, terminal ETA and stream closure passed');
  } finally {
    stream.close();
  }
  if (process.argv.includes('--pause')) {
    const input = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      await input.question(
        'Press Enter after controlled API restart and readiness. ',
        { signal: AbortSignal.timeout(300000) },
      );
    } finally {
      input.close();
    }
  }
  assert.equal((await request(order, buyer)).status, 'DELIVERED');
  phase = 'durable tracking replay';
  const replay = await openTracking(base, id, buyer.token, snapshot.id);
  try {
    assert.equal((await replay.next())?.data.status, 'PICKED_UP');
    assert.equal((await replay.next())?.event, 'completed');
    assert.equal((await replay.next())?.data.status, 'DELIVERED');
    assert.equal(await replay.next(), null);
  } finally {
    replay.close();
  }
  console.log(
    'Authenticated completed order read and durable SSE replay passed',
  );
}
smoke().catch(() => {
  console.error('Public smoke failed during', phase);
  process.exitCode = 1;
});
