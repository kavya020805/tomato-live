import { randomBytes } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../../src/db/database.ts';

export const productionAddress = '13.200.89.70';
export class UnsafeTarget extends Error {}

// Literal loopback addresses only. A name such as localhost could be remapped.
const loopback = new Set(['127.0.0.1', '[::1]']);

export function assertTarget(value: string | URL): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new UnsafeTarget('The target is not a valid URL.');
  }
  if (url.hostname === productionAddress)
    throw new UnsafeTarget('The production address is never a valid target.');
  if (!loopback.has(url.hostname))
    throw new UnsafeTarget('Only literal loopback addresses are allowed.');
  if (url.protocol !== 'http:' || !url.port || url.username || url.password)
    throw new UnsafeTarget('Use http, an explicit port and no credentials.');
  return url;
}

/** The API never redirects, so any redirect is treated as an escape attempt. */
export function rejectRedirect(status: number, location: string | null) {
  if (status < 300 || status > 399) return;
  let outside = true;
  try {
    if (location) {
      assertTarget(location);
      outside = false;
    }
  } catch {
    /* Reported below without echoing the location. */
  }
  throw new UnsafeTarget(
    outside
      ? 'The server redirected outside the approved target.'
      : 'The server returned an unexpected redirect.',
  );
}

const runPattern = /^\d{8}t\d{6}-[0-9a-f]{8}$/;
export function createRunId(now = new Date()) {
  const stamp = now
    .toISOString()
    .slice(0, 19)
    .replace(/[-:]/g, '')
    .toLowerCase();
  return stamp + '-' + randomBytes(4).toString('hex');
}

export function assertRunId(value: string) {
  if (!runPattern.test(value))
    throw new UnsafeTarget('That is not a simulator run identifier.');
  return value;
}

export const label = 'tomato.simulator.run';
/** Every name derives from the run, so one run cannot address another. */
export function resourceNames(run: string) {
  const prefix = 'tomato-sim-' + assertRunId(run);
  return {
    network: prefix,
    postgres: prefix + '-db',
    worker: prefix + '-worker',
    api: (index: number) => `${prefix}-api-${index + 1}`,
    database: 'tomato_sim_' + run.replace('-', '_'),
    marker: 'tomato-simulator:' + run,
  };
}

export function assertIdentity(
  found: { name: string; marker: string | null } | undefined,
  run: string,
) {
  const expected = resourceNames(run);
  if (found?.name !== expected.database || found.marker !== expected.marker)
    throw new UnsafeTarget('The database does not belong to this run.');
}

/** Call before any direct write. Checks the name and the creation marker. */
export async function assertDisposable(
  db: Kysely<DatabaseTables>,
  run: string,
) {
  const { rows } = await sql<{
    name: string;
    marker: string | null;
  }>`SELECT current_database() AS name,
    shobj_description(oid,'pg_database') AS marker
    FROM pg_database WHERE datname=current_database()`.execute(db);
  assertIdentity(rows[0], run);
}

/** A container may be removed only if both its name and its label match. */
export function removable(
  resources: { name: string; run: string }[],
  run: string,
) {
  const { network } = resourceNames(run);
  return resources
    .filter(
      (item) =>
        item.run === run &&
        (item.name === network || item.name.startsWith(network + '-')),
    )
    .map((item) => item.name);
}
