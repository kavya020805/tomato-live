import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { sql } from 'kysely';
import { openDatabase } from '../src/db/database.ts';
import { createLogger } from '../src/logger.ts';
import { findNearbyRiders } from '../src/location/search.ts';
import { postgisImage } from '../test/integration/postgis-image.ts';
import { testEnv } from '../test/support/config.ts';
import { measurePlans } from './location-plans.ts';

const pickup = { lat: 23.0225, lng: 72.5714 };
const network = 'location-' + randomUUID();
const database = network + '-db';
const apiNames = [network + '-a', network + '-b'];
const image = 'tomato-live-api:smoke';
const password = randomBytes(24).toString('hex');
const env = {
  ...process.env,
  ...testEnv,
  POSTGRES_PASSWORD: password,
  DATABASE_URL:
    'postgresql://postgres:' + password + '@' + database + ':5432/postgres',
};
function docker(...args: string[]) {
  return execFileSync('docker', args, {
    env,
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 8 * 1024 * 1024,
  }).trim();
}
function address(name: string, port: number) {
  return docker('port', name, port + '/tcp');
}
async function ready(probe: () => Promise<boolean>) {
  for (let i = 0; i < 120; i++) {
    try {
      if (await probe()) return;
    } catch {
      /* still starting */
    }
    await wait(500);
  }
  throw new Error('Container startup timeout');
}
async function start() {
  docker('network', 'create', network);
  const common = ['--network', network];
  docker(
    'run',
    '-d',
    ...common,
    '--name',
    database,
    '-e',
    'POSTGRES_PASSWORD',
    '-p',
    '127.0.0.1::5432',
    postgisImage,
  );
  await ready(async () =>
    docker(
      'exec',
      database,
      'pg_isready',
      '-h',
      '127.0.0.1',
      '-U',
      'postgres',
    ).includes('accepting connections'),
  );
  common.push('-e', 'DATABASE_URL');
  for (let i = 0; i < 2; i++)
    docker(
      'run',
      '--rm',
      ...common,
      image,
      'node',
      'apps/api/dist/db/migrate.js',
    );
  const urls: string[] = [];
  for (const name of apiNames) {
    docker(
      'run',
      '-d',
      ...common,
      '--name',
      name,
      '-e',
      'JWT_SECRET',
      '-e',
      'PAYMENT_WEBHOOK_SECRET',
      '-e',
      'ENABLE_EVAL_ENDPOINTS=true',
      '-p',
      '127.0.0.1::3000',
      image,
    );
    const url = 'http://' + address(name, 3000);
    await ready(async () => (await fetch(url + '/ready')).ok);
    urls.push(url);
  }
  return urls;
}

type Actor = { id: string; token: string };
async function post(url: string, body: object, token?: string) {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(body),
  });
}
function metrics(ms: number[], seconds: number) {
  ms.sort((a, b) => a - b);
  return {
    attempts: ms.length,
    perSecond: +(ms.length / seconds).toFixed(2),
    latencyMs: [0.5, 0.95, 0.99].map(
      (q) => +ms[Math.ceil(q * ms.length) - 1]!.toFixed(2),
    ),
  };
}

async function workloads(db: ReturnType<typeof openDatabase>, urls: string[]) {
  const fixture = await post(urls[0] + '/api/eval/actors', {
    riders: 100,
    restaurants: 1,
    customers: 1,
    rider_capacity: 2,
    near: pickup,
  });
  const { riders } = (await fixture.json()) as { riders: Actor[] };
  if (riders.length !== 100) throw new Error('Invalid fixture');
  const point = (i: number) => ({
    lat: pickup.lat + (i % 100) * 0.00001,
    lng: pickup.lng + i * 0.000001,
  });
  for (const [scenario, count, spacing] of [
    ['evaluator', 1200, 50],
    ['burst', 100, 0],
    ['same', 100, 0],
    ['mixed', 400, 25],
    ['higher', 1000, 10],
  ] as const) {
    await sql`TRUNCATE rider_locations`.execute(db);
    const same = scenario === 'same';
    const mixed = scenario === 'mixed';
    const origin =
      (
        await sql<{ now: Date }>`SELECT statement_timestamp() AS now`.execute(
          db,
        )
      ).rows[0]!.now.getTime() - 2000;
    const writes: number[] = [],
      reads: number[] = [];
    let accepted = 0,
      stale = 0,
      failures = 0;
    const start = performance.now();
    async function run(i: number, read: boolean) {
      if (spacing)
        await wait(Math.max(0, start + i * spacing - performance.now()));
      const before = performance.now();
      try {
        if (read) {
          const rows = await findNearbyRiders(db, {
            pickup,
            limit: 10,
            radiusMeters: 1000,
          });
          if (
            (i > 100 && rows.length !== 10) ||
            rows.some(
              (r, j) =>
                r.distance_meters > 1000 ||
                r.distance_meters < (rows[j - 1]?.distance_meters ?? 0) ||
                r.capacity !== 2,
            ) ||
            new Set(rows.map((r) => r.rider_id)).size !== rows.length
          )
            failures++;
        } else {
          const rider = riders[same ? 0 : i % 100]!;
          const n = same ? (i * 37) % 100 : i;
          const coords = point(n);
          const response = await post(
            urls[same ? i % 2 : 0] + '/api/riders/' + rider.id + '/location',
            {
              ...coords,
              ...(same
                ? { observed_at: new Date(origin + n * 10).toISOString() }
                : {}),
            },
            rider.token,
          );
          const body = await response.json();
          if (
            response.status === 200 &&
            body.rider_id === rider.id &&
            body.lat === coords.lat &&
            body.lng === coords.lng &&
            body.online
          )
            accepted++;
          else if (
            same &&
            n !== 99 &&
            response.status === 409 &&
            body.error.code === 'STALE_LOCATION'
          )
            stale++;
          else failures++;
        }
      } catch {
        failures++;
      }
      (read ? reads : writes).push(performance.now() - before);
    }
    const tasks = Array.from({ length: count }, (_, i) => run(i, false));
    if (mixed) for (let i = 0; i < count; i++) tasks.push(run(i, true));
    await Promise.all([
      ...tasks,
      wait(Math.max(0, start + count * spacing - performance.now())),
    ]);
    const seconds = (performance.now() - start) / 1000;
    const { rows } = await sql<{ id: string; lat: number; lng: number }>`
      SELECT rider_id AS id,ST_Y(position::geometry) AS lat,ST_X(position::geometry) AS lng FROM rider_locations
    `.execute(db);
    const correct = riders.slice(0, same ? 1 : 100).filter(({ id }, i) => {
      const expected = point(same ? 99 : count - 100 + i);
      const actual = rows.find((row) => row.id === id);
      return actual?.lat === expected.lat && actual.lng === expected.lng;
    }).length;
    console.log(
      JSON.stringify({
        scenario,
        seconds: +seconds.toFixed(3),
        writes: metrics(writes, seconds),
        reads: mixed ? metrics(reads, seconds) : undefined,
        accepted,
        stale,
        failures,
        rows: rows.length,
        correct,
      }),
    );
    if (
      failures ||
      accepted + stale !== count ||
      correct !== rows.length ||
      correct !== (same ? 1 : 100)
    )
      throw new Error('Workload validation failed');
  }
}
let stage = 'startup';
try {
  const urls = await start();
  const db = openDatabase(
    'postgresql://postgres:' +
      password +
      '@' +
      address(database, 5432) +
      '/postgres',
    createLogger('silent'),
  );
  try {
    stage = 'plans';
    await measurePlans(db, pickup);
    await sql`TRUNCATE actors CASCADE`.execute(db);
    stage = 'HTTP';
    await workloads(db, urls);
    stage = 'logs';
    for (const name of apiNames) {
      const logs = docker('logs', name);
      if (
        !logs ||
        logs.includes(String(pickup.lat)) ||
        logs.includes(String(pickup.lng)) ||
        logs.includes('Bearer ')
      )
        throw new Error('Unsafe logs');
    }
    console.log('Container checks passed');
  } finally {
    await db.destroy();
  }
} catch (error) {
  const code =
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'string' &&
    /^[A-Z0-9_]{1,32}$/.test(error.code)
      ? error.code
      : 'FAILED';
  console.error('Location benchmark failed during ' + stage, code);
  process.exitCode = 1;
} finally {
  for (const name of [...apiNames, database]) {
    try {
      docker('rm', '-fv', name);
    } catch {
      /* may not have started */
    }
  }
  try {
    docker('network', 'rm', network);
  } catch {
    process.exitCode = 1;
  }
}
