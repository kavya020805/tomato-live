import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';
import { postgisImage } from '../test/integration/postgis-image.ts';
import { testEnv } from '../test/support/config.ts';
import { sign } from '../test/support/payment.ts';

const network = 'payment-' + randomUUID();
const db = network + '-db';
const api = network + '-api';
const worker = network + '-worker';
const image = 'tomato-live-api:smoke';
const password = randomBytes(24).toString('hex');
const env = {
  ...process.env,
  ...testEnv,
  POSTGRES_PASSWORD: password,
  DATABASE_URL:
    'postgresql://postgres:' + password + '@' + db + ':5432/postgres',
};
function docker(...args: string[]) {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: 'pipe',
    env,
    timeout: 180000,
  }).trim();
}
class SmokeError extends Error {}
function check(ok: boolean, label: string) {
  if (!ok) throw new SmokeError(label);
}
async function ready(probe: () => Promise<boolean>) {
  for (let i = 0; i < 120; i++) {
    try {
      if (await probe()) return;
    } catch {
      /* The service may still be starting. */
    }
    await wait(500);
  }
  throw new SmokeError('Service startup timed out');
}
async function run() {
  docker('network', 'create', network);
  docker(
    'run',
    '-d',
    '--network',
    network,
    '--name',
    db,
    '-e',
    'POSTGRES_PASSWORD',
    postgisImage,
  );
  await ready(async () =>
    docker(
      'exec',
      db,
      'pg_isready',
      '-h',
      '127.0.0.1',
      '-U',
      'postgres',
    ).includes('accepting connections'),
  );
  const common = ['--network', network, '-e', 'DATABASE_URL'];
  for (let i = 0; i < 2; i++)
    docker(
      'run',
      '--rm',
      ...common,
      image,
      'node',
      'apps/api/dist/db/migrate.js',
    );
  docker(
    'run',
    '-d',
    ...common,
    '--name',
    api,
    '-e',
    'JWT_SECRET',
    '-e',
    'PAYMENT_WEBHOOK_SECRET',
    '-e',
    'ENABLE_EVAL_ENDPOINTS=true',
    '-e',
    'DISPATCH_WORKER_ENABLED=true',
    '-e',
    'RATE_LIMIT_ENABLED',
    '-p',
    '127.0.0.1::3000',
    image,
  );
  let base = 'http://' + docker('port', api, '3000/tcp');
  await ready(async () => (await fetch(base + '/ready')).ok);
  check(
    (await fetch(base + '/health')).ok && (await fetch(base + '/docs/')).ok,
    'Probes and docs',
  );
  const docs = await (await fetch(base + '/docs/json')).json();
  check(
    docs.paths['/api/payments/webhook'].post.security.length === 0,
    'OpenAPI',
  );
  const post = (
    path: string,
    payload: unknown,
    headers: Record<string, string> = {},
  ) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    });
  const actors = await (
    await post('/api/eval/actors', {
      customers: 1,
      restaurants: 1,
      riders: 2,
      rider_capacity: 2,
      near: { lat: 23.02, lng: 72.57 },
    })
  ).json();
  check(actors.riders.length === 2, 'Provisioning');
  const customer = { authorization: 'Bearer ' + actors.customers[0].token };
  const owner = actors.restaurants[0];
  const place = () =>
    post(
      '/api/orders',
      { restaurant_id: owner.id, total: 29800 },
      { ...customer, 'idempotency-key': randomUUID() },
    );
  const { id } = await (await place()).json();
  const path = '/api/orders/' + id;
  const status = (status: string) =>
    post(
      path + '/status',
      { status },
      { authorization: 'Bearer ' + owner.token },
    );
  check((await status('ACCEPTED')).status === 409, 'Unpaid acceptance');
  const event = {
    id: 'evt_🍅',
    type: 'payment.succeeded',
    data: { order_id: id, amount: 29800 },
  };
  const body = Buffer.from(JSON.stringify(event, null, 2) + '\n');
  const signature = sign(body);
  const webhook = base + '/api/payments/webhook';
  async function send(
    payload: Buffer<ArrayBuffer>,
    header: string,
    expected: number,
  ) {
    const response = await fetch(base + '/api/payments/webhook', {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=UTF-8',
        'x-signature': header,
      },
      body: payload,
    });
    check(response.status === expected, 'Webhook HTTP ' + expected);
    return response.json();
  }
  await send(body, sign(body, 0), 401);
  await send(body, sign(body, undefined, password), 401);
  await send(
    Buffer.from(
      JSON.stringify(
        { data: event.data, type: event.type, id: event.id },
        null,
        2,
      ) + '\n',
    ),
    signature,
    401,
  );
  await new Promise<void>((resolve, reject) => {
    const req = request(
      webhook,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Signature': [signature, signature],
        },
      },
      (res) => {
        res.resume();
        if (res.statusCode === 401) resolve();
        else reject(new SmokeError('Repeated headers'));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
  check(
    (await send(body, signature, 200)).payment_status === 'SUCCEEDED',
    'Settlement',
  );
  const read = await (await fetch(base + path, { headers: customer })).json();
  check(
    read.status === 'PLACED' && read.payment_status === 'SUCCEEDED',
    'Paid read',
  );
  for (const target of ['ACCEPTED', 'READY'])
    check((await status(target)).status === 200, target);
  check(
    (await send(body, signature, 409)).error.code === 'PAYMENT_EVENT_REPLAYED',
    'Replay',
  );
  const query = `SELECT (SELECT count(*) FROM payment_events),(SELECT count(*) FROM dispatch_requests WHERE invalidated_at IS NULL),(SELECT count(*) FROM orders WHERE status='READY' AND payment_status='SUCCEEDED' AND version=3)`;
  check(
    docker('exec', db, 'psql', '-U', 'postgres', '-Atc', query) === '1|1|1',
    'Settlement and handoff counts',
  );
  const ping = (index: number) =>
    post(
      '/api/riders/' + actors.riders[index].id + '/location',
      { lat: 23.0201234, lng: 72.57 },
      { authorization: 'Bearer ' + actors.riders[index].token },
    );
  const offers = async (index: number) => {
    const rider = actors.riders[index];
    const response = await fetch(base + '/api/riders/' + rider.id + '/offers', {
      headers: { authorization: 'Bearer ' + rider.token },
    });
    check(
      response.ok && response.headers.get('cache-control') === 'no-store',
      'Offers headers',
    );
    const { offers } = await response.json();
    return offers;
  };
  check((await ping(0)).ok, 'First rider ping');
  await ready(async () => (await offers(0))[0]?.order_id === id);
  check((await ping(1)).ok, 'Second rider ping');
  const other = await (await place()).json();
  const cli = execFileSync(
    process.execPath,
    [
      'apps/api/scripts/payment.ts',
      '--order',
      other.id,
      '--amount',
      '29800',
      '--url',
      base,
    ],
    { encoding: 'utf8', stdio: 'pipe', env },
  );
  check(cli.trim() === 'Payment webhook HTTP 200', 'Simulator');
  docker('stop', api);
  check(
    docker('inspect', '--format', '{{.State.ExitCode}}', api) === '0',
    'API drained',
  );
  // Leave the pending reservation untouched for a full wall-clock deadline.
  await wait(30100);
  docker('stop', db);
  docker(
    'run',
    '-d',
    ...common,
    '--name',
    worker,
    image,
    'node',
    'apps/api/dist/worker.js',
  );
  await ready(async () =>
    docker('logs', worker).includes('Dispatch transaction failed'),
  );
  docker('start', db);
  await ready(
    async () =>
      docker(
        'exec',
        db,
        'psql',
        '-U',
        'postgres',
        '-Atc',
        "SELECT string_agg(state,',' ORDER BY attempt) FROM dispatch_offers",
      ) === 'EXPIRED,PENDING',
  );
  docker('stop', worker);
  check(
    docker('inspect', '--format', '{{.State.ExitCode}}', worker) === '0',
    'Worker drained',
  );
  docker('start', api);
  base = 'http://' + docker('port', api, '3000/tcp');
  await ready(async () => (await fetch(base + '/ready')).ok);
  check(
    (await offers(0)).length === 0 && (await offers(1))[0]?.order_id === id,
    'Recovered rotation',
  );
  // A separate service area isolates the delivery cases from the rotation fixture.
  const near = { lat: 19.07, lng: 72.88 };
  const fleet = await (
    await post('/api/eval/actors', {
      customers: 1,
      restaurants: 1,
      riders: 1,
      rider_capacity: 2,
      near,
    })
  ).json();
  const rider = fleet.riders[0],
    store = fleet.restaurants[0];
  const buyer = { authorization: 'Bearer ' + fleet.customers[0].token };
  const courier = { authorization: 'Bearer ' + rider.token };
  const riderPath = '/api/riders/' + rider.id;
  const location = () => post(riderPath + '/location', near, courier);
  const list = async () =>
    (
      await (
        await fetch(base + riderPath + '/offers', { headers: courier })
      ).json()
    ).offers as { offer_id: string; order_id: string }[];
  const audit = (query: string) =>
    docker('exec', db, 'psql', '-U', 'postgres', '-Atc', query);
  const capacity = () =>
    audit(`SELECT count(*) FILTER(WHERE d.state='ACCEPTED'),count(d.slot_limit),count(*) FILTER(WHERE d.state='COMPLETED')
    FROM dispatch_offers d JOIN orders o ON o.id=d.order_id WHERE o.total=12345`);
  const deliver = async (order: string) => {
    for (const target of ['PICKED_UP', 'DELIVERED']) {
      const result = await post(
        '/api/orders/' + order + '/status',
        { status: target },
        courier,
      );
      check(result.ok && (await result.json()).status === target, target);
    }
    const final = await (
      await fetch(base + '/api/orders/' + order, { headers: buyer })
    ).json();
    check(
      final.status === 'DELIVERED' &&
        final.payment_status === 'SUCCEEDED' &&
        !final.rider_id,
      'Delivered read',
    );
  };
  const signatures: string[] = [];
  async function reserve() {
    const key = randomUUID();
    const create = () =>
      post(
        '/api/orders',
        { restaurant_id: store.id, total: 12345 },
        { ...buyer, 'idempotency-key': key },
      );
    const initial = await (await create()).json();
    const order = initial.id;
    const url = '/api/orders/' + order;
    const move = (status: string) =>
      post(
        url + '/status',
        { status },
        { authorization: 'Bearer ' + store.token },
      );
    check((await move('ACCEPTED')).status === 409, 'Unpaid order');
    const payment = Buffer.from(
      JSON.stringify({
        id: randomUUID(),
        type: 'payment.succeeded',
        data: { order_id: order, amount: 12345 },
      }),
    );
    const signed = sign(payment);
    signatures.push(signed);
    await send(payment, signed, 200);
    for (const target of ['ACCEPTED', 'READY'])
      check((await move(target)).ok, target);
    await ready(async () =>
      (await list()).some((item) => item.order_id === order),
    );
    const offer = (await list()).find((item) => item.order_id === order)!;
    const accept = () =>
      fetch(base + riderPath + '/offers/' + offer.offer_id + '/accept', {
        method: 'POST',
        headers: courier,
      });
    const result = await accept();
    check(
      result.ok && (await result.json()).order_id === order,
      'Offer acceptance',
    );
    check((await list()).length === 0, 'Pending list after acceptance');
    for (const headers of [buyer, courier]) {
      const record = await (await fetch(base + url, { headers })).json();
      check(
        record.status === 'READY' && record.rider_id === rider.id,
        'Assigned read',
      );
    }
    check(
      JSON.stringify(await (await create()).json()) === JSON.stringify(initial),
      'Creation replay',
    );
    return { order, accept };
  }
  check((await location()).ok, 'Delivery ping');
  const first = await reserve();
  docker('restart', api);
  base = 'http://' + docker('port', api, '3000/tcp');
  await ready(async () => (await fetch(base + '/ready')).ok);
  await ready(
    async () =>
      audit(
        "SELECT count(*) FROM dispatch_offers WHERE state='ACCEPTED' AND expires_at<=clock_timestamp()",
      ) === '1',
  );
  check(
    (await first.accept()).ok && capacity() === '1|1|0',
    'Restart and deadline',
  );
  await deliver(first.order);
  check(capacity() === '0|0|1', 'First release');
  check(
    audit(
      "SELECT string_agg(e.status,',' ORDER BY e.sequence) FROM order_events e JOIN orders o ON o.id=e.order_id WHERE o.total=12345",
    ) === 'PLACED,ACCEPTED,READY,PICKED_UP,DELIVERED',
    'History',
  );
  check((await location()).ok, 'Fresh ping');
  const left = await reserve(),
    right = await reserve();
  check(capacity() === '2|2|1', 'Two assignments');
  await deliver(left.order);
  check(
    capacity() === '1|1|2' && (await right.accept()).ok,
    'Independent release',
  );
  const reused = await reserve();
  check(capacity() === '2|2|2', 'Refilled slot');
  await deliver(right.order);
  await deliver(reused.order);
  check(capacity() === '0|0|4', 'All delivery slots released');
  const logs = docker('logs', api) + docker('logs', worker);
  for (const value of [
    ...signatures,
    rider.token,
    store.token,
    fleet.customers[0].token,
    password,
    env.JWT_SECRET,
    env.PAYMENT_WEBHOOK_SECRET,
    signature,
    signature.split('v1=')[1]!,
    body.toString(),
    event.id,
    owner.token,
    actors.customers[0].token,
    actors.riders[0].token,
    actors.riders[1].token,
    '23.0201234',
  ])
    check(!logs.includes(value), 'Sensitive log entry');
  process.stdout.write(
    'Container payment flow, replay, handoff, dispatch, expiry, outage recovery, assignment restart, delivery, capacity reuse, logs and CLI passed.\n',
  );
}

try {
  await run();
} catch (error) {
  const reason =
    error instanceof SmokeError ? error.message : 'Docker or CLI failed';
  process.stderr.write('Payment smoke failed: ' + reason + '\n');
  process.exitCode = 1;
} finally {
  for (const args of [
    ['rm', '-fv', worker],
    ['rm', '-fv', api],
    ['rm', '-fv', db],
    ['network', 'rm', network],
  ]) {
    try {
      docker(...args);
    } catch {
      process.exitCode = 1;
    }
  }
}
