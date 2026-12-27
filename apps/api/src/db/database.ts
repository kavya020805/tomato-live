import { Kysely, PostgresDialect, sql } from 'kysely';
import { Pool } from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { IdentityTables } from '../identity/model.ts';
import type { LocationTables } from '../location/service.ts';
import type { OrderTables } from '../orders/model.ts';
import type { PaymentTables } from '../payments/model.ts';

import type { DemoTables } from '../demo/model.ts';
import type { RouteTables } from '../batching/model.ts';
import type { RateLimitTables } from '../rate-limit/store.ts';
import type { BudgetTables } from '../support/budget.ts';

export type DatabaseTables = DemoTables &
  BudgetTables &
  RateLimitTables &
  RouteTables &
  IdentityTables &
  OrderTables &
  PaymentTables &
  LocationTables;

export function openDatabase(
  connectionString: string,
  log: FastifyBaseLogger,
  statementTimeoutMs = 2_000,
) {
  const pool = new Pool({
    connectionString,
    max: 10,
    connectionTimeoutMillis: 2_000,
    statement_timeout: statementTimeoutMs,
    query_timeout: statementTimeoutMs + 1_000,
    options: '-c timezone=UTC',
  });

  // A terminated backend can reject the transaction AND emit a separate
  // client error while checked out. Keep a listener for the client's lifetime.
  pool.on('connect', (client) => {
    client.on('error', (err) => log.warn({ err }, 'Database connection lost'));
  });

  // An idle connection can fail independently of any request.
  pool.on('error', (err) =>
    log.warn({ err }, 'Idle database connection failed'),
  );

  return new Kysely<DatabaseTables>({ dialect: new PostgresDialect({ pool }) });
}

export interface AppDatabase {
  db: Kysely<DatabaseTables>;
  check(): Promise<boolean>;
  close(): Promise<void>;
}

export function createDatabase(
  databaseUrl: string,
  log: FastifyBaseLogger,
): AppDatabase {
  const db = openDatabase(databaseUrl, log);
  return {
    db,
    async check() {
      const result = await sql<{ available: boolean }>`
        SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'postgis')
          AND length(postgis_lib_version()) > 0 AS available
      `.execute(db);
      return result.rows[0]?.available === true;
    },
    async close() {
      await db.destroy();
    },
  };
}
