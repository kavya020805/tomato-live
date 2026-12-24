import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { sql } from 'kysely';
import { openDatabase } from '../src/db/database.ts';
import { migrateToLatest } from '../src/db/migrations.ts';
import { candidateQuery } from '../src/dispatch/reserve.ts';
import { createLogger } from '../src/logger.ts';
import { postgisImage } from '../test/integration/postgis-image.ts';
import { testEnv } from '../test/support/config.ts';
import { readyOrders, seedDispatch } from '../test/support/dispatch.ts';

async function benchmark() {
  const batching = process.argv.includes('--batching');
  const pg = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  const db = openDatabase(pg.getConnectionUri(), createLogger('silent'));
  const internal = new URL(pg.getConnectionUri());
  internal.hostname = '127.0.0.1';
  internal.port = '5432';
  const apis: string[] = [];
  function docker(...args: string[]) {
    return execFileSync('docker', args, {
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 60000,
      env: { ...process.env, ...testEnv, DATABASE_URL: internal.toString() },
    }).trim();
  }
  try {
    if ((await migrateToLatest(db)).error) throw new Error('Migration failed');
    await seedDispatch(db, 100, 2, 10);
    await sql`ANALYZE rider_locations; ANALYZE rider_profiles; ANALYZE actors`.execute(
      db,
    );
    for (const port of [3100, 3101]) {
      const name = 'dispatch-' + randomUUID();
      docker(
        'run',
        '-d',
        '--name',
        name,
        '--network',
        'container:' + pg.getId(),
        '-e',
        'DATABASE_URL',
        '-e',
        'JWT_SECRET',
        '-e',
        'PAYMENT_WEBHOOK_SECRET',
        '-e',
        'DISPATCH_WORKER_ENABLED=true',
        '-e',
        'BATCHING_ENABLED=' + batching,
        '-e',
        'LOG_LEVEL=debug',
        '-e',
        'PORT=' + port,
        batching ? 'tomato-live-api:phase8a' : 'tomato-live-api:smoke',
      );
      apis.push(name);
    }
    for (const name of apis) {
      for (
        let i = 0;
        !docker('logs', name).includes('Dispatch worker started');
        i++
      ) {
        if (i === 50) throw new Error('Startup timeout');
        await wait(100);
      }
    }
    await sql`UPDATE rider_locations SET received_at=statement_timestamp()`.execute(
      db,
    );
    const ids = await readyOrders(db, 300);
    const plan = await sql<{
      'QUERY PLAN': string;
    }>`EXPLAIN (ANALYZE,BUFFERS) ${candidateQuery(ids[0]!, 3000)}`.execute(db);
    console.log(
      plan.rows
        .map((row) => row['QUERY PLAN'])
        .filter((line) =>
          /rider_locations|dispatch_live_slot|Sort Method|Execution Time/.test(
            line,
          ),
        ),
    );
    const start = performance.now();
    let connections = 0,
      blocked = 0,
      samples = 0;
    while (performance.now() - start < 20000) {
      const sample = (
        await sql<{ clients: number; locks: number; processed: number }>`
        SELECT count(*)::int AS clients, count(*) FILTER(WHERE wait_event_type='Lock')::int AS locks,
          (SELECT count(*)::int FROM dispatch_requests WHERE misses>0 OR next_attempt_at > statement_timestamp()+interval '5 seconds') AS processed
        FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
      `.execute(db)
      ).rows[0]!;
      connections = Math.max(connections, sample.clients);
      blocked = Math.max(blocked, sample.locks);
      samples++;
      if (sample.processed === 300) break;
      await wait(20);
    }
    const {
      rows: [stats],
    } = await sql<{
      offers: number;
      active: number;
      unique_orders: number;
      violations: number;
      queued: number;
      orders: number;
      elapsed_ms: number;
      percentiles: number[];
    }>`
      SELECT count(*)::int AS offers,
        count(*) FILTER (WHERE slot_limit IS NOT NULL AND expires_at > statement_timestamp())::int AS active,
        count(DISTINCT d.order_id)::int AS unique_orders,
        (SELECT count(*)::int FROM (SELECT rider_id FROM dispatch_offers WHERE slot_limit IS NOT NULL GROUP BY rider_id HAVING count(*)>2) v) AS violations,
        (SELECT count(*)::int FROM dispatch_requests WHERE invalidated_at IS NULL AND misses>0) AS queued,
        (SELECT count(*)::int FROM dispatch_requests WHERE invalidated_at IS NULL) AS orders,
        max(extract(epoch FROM d.created_at-q.created_at)*1000)::float8 AS elapsed_ms,
        percentile_cont(ARRAY[0.5,0.95,0.99]) WITHIN GROUP (ORDER BY extract(epoch FROM d.created_at-q.created_at)*1000) AS percentiles
      FROM dispatch_offers d JOIN dispatch_requests q USING(order_id)
    `.execute(db);
    const logs = apis.map((name) => docker('logs', name));
    const errors = logs.reduce(
      (n, s) => n + (s.match(/"level":(50|60)/g)?.length ?? 0),
      0,
    );
    const perWorker = logs.map(
      (s) => s.match(/"outcome":"offered"/g)?.length ?? 0,
    );
    const contended = logs.map(
      (s) => s.match(/"outcome":"contended"/g)?.length ?? 0,
    );
    const memory = docker(
      'stats',
      '--no-stream',
      '--format',
      '{{.MemUsage}}',
      ...apis,
      pg.getId(),
    ).split(/\r?\n/);
    console.log({
      stats,
      offersPerSecond: stats ? (stats.offers * 1000) / stats.elapsed_ms : 0,
      connections,
      blocked,
      samples,
      errors,
      perWorker,
      contended,
      memory,
    });
    if (
      !stats ||
      stats.active !== 200 ||
      stats.offers !== 200 ||
      stats.unique_orders !== 200 ||
      stats.violations ||
      stats.queued !== 100 ||
      stats.orders !== 300 ||
      errors ||
      perWorker.some((n) => !n)
    )
      throw new Error('Dispatch invariant failed');
  } finally {
    try {
      for (const name of apis) docker('rm', '-f', name);
    } finally {
      await db.destroy();
      await pg.stop();
    }
  }
}

try {
  await benchmark();
} catch {
  console.error(
    'Isolated dispatch benchmark failed. Check Docker, the smoke image and invariant counts.',
  );
  process.exitCode = 1;
}
