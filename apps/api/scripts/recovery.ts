import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { sql, type Transaction } from 'kysely';
import type { DatabaseTables } from '../src/db/database.ts';
import {
  apis,
  docker,
  launchWorker,
  port,
  until,
  urls,
  worker,
  type Db,
} from './bench-stack.ts';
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

function address(container: string) {
  return docker(
    'inspect',
    '--format',
    '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}',
    container,
  );
}
function exitCode(container: string) {
  return docker('inspect', '--format', '{{.State.ExitCode}}', container);
}
async function blocked(tx: Transaction<DatabaseTables>) {
  for (let i = 0; i < 150; i++) {
    const result = await sql`SELECT FROM pg_locks WHERE NOT granted
    AND pg_backend_pid()=ANY(pg_blocking_pids(pid))`.execute(tx);
    if (result.rows.length) return;
    await wait(20);
  }
  throw new Error('No blocked backend');
}

export async function recover(db: Db, report: Record<string, unknown>) {
  const api = apis[0]!;
  const people = await provision(1, 1, 1);
  const buyer = people.customers[0]!,
    store = people.restaurants[0]!,
    rider = people.riders[0]!;
  const id = await checkout(buyer, store);
  await transition(id, store, 'ACCEPTED');
  const ip = address(api);
  const idle = await sql<{
    killed: boolean;
  }>`SELECT pg_terminate_backend(pid) AS killed FROM pg_stat_activity
  WHERE datname=current_database() AND client_addr=${ip}::inet AND state='idle'`.execute(
    db,
  );
  assert(idle.rows.length && idle.rows.every((row) => row.killed));
  report.terminatedIdle = idle.rows.length;
  await request(riderPath(rider) + '/location', rider, near, { api: 0 });
  // SIGTERM after the API has entered the transaction. Release only after signalling.
  let ready: ReturnType<typeof transition> | undefined;
  await db.transaction().execute(async (tx) => {
    await sql`SELECT FROM orders WHERE id=${id} FOR UPDATE`.execute(tx);
    ready = transition(id, store, 'READY', { api: 0 });
    void ready.catch(() => {
      /* observed immediately after unlocking */
    });
    await blocked(tx);
    docker('kill', '--signal=TERM', api);
  });
  assert.equal((await ready)?.status, 'READY');
  await until(
    async () =>
      docker('inspect', '--format', '{{.State.Running}}', api) === 'false',
  );
  assert.equal(exitCode(api), '0');
  report.drained = true;
  docker('start', api);
  urls[0] = 'http://' + port(api, '3000');
  await until(async () => (await fetch(urls[0] + '/ready')).ok);
  // No other worker exists. Force death after order and request locks, before insertion.
  await db.transaction().execute(async (tx) => {
    await sql`SELECT FROM rider_profiles WHERE actor_id=${rider.id} FOR UPDATE`.execute(
      tx,
    );
    launchWorker();
    await blocked(tx);
    docker('kill', '--signal=KILL', worker);
  });
  assert.equal(exitCode(worker), '137');
  const pending =
    await sql`SELECT FROM dispatch_requests q WHERE q.order_id=${id}
    AND next_attempt_at<=clock_timestamp() AND assigned_at IS NULL AND invalidated_at IS NULL
    AND NOT EXISTS(SELECT FROM dispatch_offers) FOR UPDATE NOWAIT`.execute(db);
  assert.equal(pending.rows.length, 1);
  report.recoveredDue = true;
  let offer: Offer | undefined;
  const rssKiB: number[] = [];
  report.workerRssKiB = rssKiB;
  for (let i = 0; i < 3; i++) {
    docker('start', worker);
    const host = address(worker);
    const clients = async () =>
      (
        await sql`SELECT FROM pg_stat_activity WHERE datname=current_database() AND client_addr=${host}::inet`.execute(
          db,
        )
      ).rows.length;
    await until(async () => (await clients()) > 0);
    if (i === 0)
      await until(async () => {
        offer = (await poll(rider)).offers[0];
        return offer?.order_id === id;
      });
    const rss = Number(
      /VmRSS:\s+(\d+)/.exec(
        docker('exec', worker, 'cat', '/proc/1/status'),
      )?.[1],
    );
    assert(rss > 0);
    rssKiB.push(rss);
    docker('stop', worker);
    assert.equal(exitCode(worker), '0');
    assert.equal(await clients(), 0);
    if (i === 0) {
      assert(offer);
      assert.deepEqual((await poll(rider)).offers, [offer]);
      await request(
        riderPath(rider) + '/offers/' + offer.offer_id + '/accept',
        rider,
      );
    }
    if (i === 1) {
      await transition(id, rider, 'PICKED_UP');
      await transition(id, rider, 'DELIVERED');
    }
  }
  const logs = docker('logs', worker);
  assert.equal(logs.match(/Dispatch worker drained/g)?.length, 3);
  assert(!/UnhandledPromiseRejection|"level":(50|60)/.test(logs));
  docker('restart', api);
  urls[0] = 'http://' + port(api, '3000');
  await until(async () => (await fetch(urls[0] + '/ready')).ok);
  const result = await request<{ status: string }>(
    '/api/orders/' + id,
    buyer,
    undefined,
    { api: 0, get: true },
  );
  assert.equal(result.status, 'DELIVERED');
  report.afterRestart = result.status;
}
