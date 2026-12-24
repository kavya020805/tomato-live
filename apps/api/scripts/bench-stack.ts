import { sql } from 'kysely';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';
import { openDatabase } from '../src/db/database.ts';
import { createLogger } from '../src/logger.ts';
import { postgisImage } from '../test/integration/postgis-image.ts';
import { testEnv } from '../test/support/config.ts';

const name = 'phase5c-' + Date.now() + '-' + randomUUID();
export const worker = name + '-worker';
const directory = '.tools/' + name;
mkdirSync('.tools', { recursive: true });
mkdirSync(directory);
let networkCreated = false;
const password = randomBytes(24).toString('hex');
export const postgres = name + '-db';
let image = 'tomato-live-api:smoke';
export const apis = [name + '-a', name + '-b'];
export const urls: string[] = [];
const database = (host: string) =>
  'postgresql://postgres:' + password + '@' + host + '/postgres';
export const docker = (...args: string[]) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 60000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      ...testEnv,
      POSTGRES_PASSWORD: password,
      DATABASE_URL: database(postgres),
    },
  }).trim();

export async function until(test: () => Promise<boolean>) {
  for (let i = 0; i < 100; i++) {
    try {
      if (await test()) return;
    } catch {
      /* Startup probes may fail before binding. */
    }
    await wait(200);
  }
  throw new Error('Startup failed');
}

export function port(container: string, internal: string) {
  const value = docker('port', container, internal + '/tcp');
  if (!/^127\.0\.0\.1:\d+$/.test(value))
    throw new Error('Expected loopback mapping');
  return value;
}

export function connectDatabase() {
  return openDatabase(database(port(postgres, '5432')), createLogger('silent'));
}
export async function start(
  embedded = true,
  batching = false,
  measureQueries = false,
  surge?: boolean,
) {
  if (surge !== undefined) image = 'tomato-live-api:phase9';
  else if (measureQueries) image = 'tomato-live-api:phase8b';
  else if (batching) image = 'tomato-live-api:phase8a';
  image = process.env.BENCH_IMAGE ?? image;
  const endpoint = docker(
    'context',
    'inspect',
    '--format',
    '{{.Endpoints.docker.Host}}',
  );
  if (process.env.DOCKER_HOST || !/^(npipe|unix):/.test(endpoint))
    throw new Error('Local Docker only');
  docker('network', 'create', name);
  networkCreated = true;
  const run = ['run', '-d', '--network', name, '--name'];
  docker(
    ...run,
    postgres,
    '-e',
    'POSTGRES_PASSWORD',
    '-p',
    '127.0.0.1::5432',
    postgisImage,
    ...(measureQueries
      ? ['-c', 'shared_preload_libraries=pg_stat_statements']
      : []),
  );
  await until(async () =>
    docker(
      'exec',
      postgres,
      'pg_isready',
      '-h',
      '127.0.0.1',
      '-U',
      'postgres',
    ).includes('accepting connections'),
  );
  docker(
    'run',
    '--rm',
    '--network',
    name,
    '-e',
    'DATABASE_URL',
    image,
    'node',
    'apps/api/dist/db/migrate.js',
  );
  for (const api of apis) {
    docker(
      ...run,
      api,
      '-p',
      '127.0.0.1::3000',
      '-e',
      'DATABASE_URL',
      '-e',
      'JWT_SECRET',
      '-e',
      'PAYMENT_WEBHOOK_SECRET',
      '-e',
      'ENABLE_EVAL_ENDPOINTS=true',
      '-e',
      'DISPATCH_WORKER_ENABLED=' + embedded,
      '-e',
      'BATCHING_ENABLED=' + batching,
      '-e',
      'SURGE_ENABLED=' + (surge ?? false),
      '-e',
      'LOG_LEVEL=debug',
      // Forwarded only when set, so earlier workloads can run either mode.
      '-e',
      'RATE_LIMIT_ENABLED',
      '-e',
      'RATE_LIMIT_CLEANUP_SECONDS',
      image,
    );
    const url = 'http://' + port(api, '3000');
    await until(async () => (await fetch(url + '/ready')).ok);
    urls.push(url);
  }
  const db = connectDatabase();
  if (measureQueries)
    await sql`CREATE EXTENSION pg_stat_statements`.execute(db);
  return db;
}

export type Db = Awaited<ReturnType<typeof start>>;
export type Actor = { id: string; token: string };

export function launchWorker(
  batching = false,
  surge = false,
  nameOverride = worker,
  lanes = 2,
) {
  docker(
    'run',
    '-d',
    '--network',
    name,
    '--name',
    nameOverride,
    '-e',
    'DISPATCH_WORKER_CONCURRENCY=' + lanes,
    '-e',
    'DATABASE_URL',
    '-e',
    'BATCHING_ENABLED=' + batching,
    '-e',
    'SURGE_ENABLED=' + surge,
    '-e',
    'LOG_LEVEL=debug',
    image,
    'node',
    'apps/api/dist/worker.js',
  );
}
export function finish(
  report: Record<string, unknown>,
  errors: Record<string, number>,
  standalone = false,
  additionalWorkers: string[] = [],
) {
  for (const args of [
    ...[...apis, ...additionalWorkers, ...(standalone ? [worker] : [])].map(
      (api) => ['rm', '-fv', api],
    ),
    ['rm', '-fv', postgres],
    ['network', 'rm', name],
  ]) {
    if (!networkCreated) break;
    try {
      docker(...args);
    } catch {
      errors.cleanup = (errors.cleanup ?? 0) + 1;
    }
  }
  const file = directory + '/summary.json';
  writeFileSync(file, JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(file, report);
  if (Object.keys(errors).length) process.exitCode = 1;
}
export async function batch<T>(
  items: T[],
  perform: (item: T, index: number) => Promise<void>,
) {
  let next = 0;
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(items.length, 12) }, async () => {
      while (next < items.length) {
        const i = next++;
        await perform(items[i]!, i);
      }
    }),
  );
  for (const result of results)
    if (result.status === 'rejected') throw result.reason;
}
