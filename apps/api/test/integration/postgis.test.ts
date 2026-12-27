import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { Client } from 'pg';
import { sql } from 'kysely';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrateToLatest } from '../../src/db/migrations.ts';
import { createLogger } from '../../src/logger.ts';
import { testEnv } from '../support/config.ts';
import { postgisImage } from './postgis-image.ts';

describe('PostgreSQL 17 and PostGIS', () => {
  let started: StartedPostgreSqlContainer | undefined;
  let defaultDatabaseUrl: string;

  beforeAll(async () => {
    started = await new PostgreSqlContainer(postgisImage)
      .withPlatform('linux/amd64')
      .start();
    defaultDatabaseUrl = started.getConnectionUri();
  });

  afterAll(async () => {
    await started?.stop();
  });

  it('reports readiness against a real PostGIS database and closes cleanly', async () => {
    const app = createApp(
      loadConfig({
        ...testEnv,
        DATABASE_URL: defaultDatabaseUrl,
        LOG_LEVEL: 'silent',
      }),
    );
    try {
      const response = await app.inject('/ready');
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: 'ready' });
    } finally {
      await app.close();
    }
  });

  it('installs PostGIS on a fresh database, records the migration and supports reruns', async () => {
    const admin = new Client({ connectionString: defaultDatabaseUrl });
    try {
      await admin.connect();
      // Bypass the image's preconfigured database and templates.
      await admin.query('CREATE DATABASE migration_test TEMPLATE template0');
    } finally {
      await admin.end();
    }

    const url = new URL(defaultDatabaseUrl);
    url.pathname = '/migration_test';
    const databaseUrl = url.toString();
    const db = openDatabase(databaseUrl, createLogger('silent'), 30_000);
    const app = createApp(
      loadConfig({
        ...testEnv,
        DATABASE_URL: databaseUrl,
        LOG_LEVEL: 'silent',
      }),
    );
    try {
      expect((await app.inject('/health')).statusCode).toBe(200);
      expect((await app.inject('/ready')).statusCode).toBe(503);
      const result = await migrateToLatest(db);
      expect(result.error).toBeUndefined();
      expect(result.results).toEqual([
        { migrationName: '0001_postgis', direction: 'Up', status: 'Success' },
        { migrationName: '0002_identity', direction: 'Up', status: 'Success' },
        { migrationName: '0003_orders', direction: 'Up', status: 'Success' },
        { migrationName: '0004_payments', direction: 'Up', status: 'Success' },
        {
          migrationName: '0005_rider_locations',
          direction: 'Up',
          status: 'Success',
        },
        { migrationName: '0006_dispatch', direction: 'Up', status: 'Success' },
        {
          migrationName: '0007_assignments',
          direction: 'Up',
          status: 'Success',
        },
        { migrationName: '0008_tracking', direction: 'Up', status: 'Success' },
        { migrationName: '0009_eta', direction: 'Up', status: 'Success' },
        { migrationName: '0010_batching', direction: 'Up', status: 'Success' },
        {
          migrationName: '0011_route_tracking',
          direction: 'Up',
          status: 'Success',
        },
        {
          migrationName: '0012_rate_limits',
          direction: 'Up',
          status: 'Success',
        },
        {
          migrationName: '0013_demo_sessions',
          direction: 'Up',
          status: 'Success',
        },
        {
          migrationName: '0014_ai_reservations',
          direction: 'Up',
          status: 'Success',
        },
      ]);
      const installed = await sql<{ version: string; server: string }>`
        SELECT postgis_lib_version() AS version, current_setting('server_version') AS server
      `.execute(db);
      expect(installed.rows[0]?.version).toMatch(/^3\.7\./);
      expect(installed.rows[0]?.server).toMatch(/^17\./);
      expect((await app.inject('/ready')).statusCode).toBe(200);
      expect(await migrateToLatest(db)).toEqual({ results: [] });
    } finally {
      await Promise.all([app.close(), db.destroy()]);
    }
  });

  it('returns 503 when PostgreSQL refuses the target database', async () => {
    const url = new URL(defaultDatabaseUrl);
    url.pathname = '/does_not_exist';
    const app = createApp(
      loadConfig({
        ...testEnv,
        DATABASE_URL: url.toString(),
        LOG_LEVEL: 'silent',
      }),
    );
    try {
      const response = await app.inject('/ready');
      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        error: { code: 'DATABASE_UNAVAILABLE' },
      });
      expect((await app.inject('/health')).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});
