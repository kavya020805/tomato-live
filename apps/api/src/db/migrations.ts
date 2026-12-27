import { type Kysely, sql } from 'kysely';
import { Migrator, type MigrationProvider } from 'kysely/migration';
import type { DatabaseTables } from './database.ts';
import * as identity from './0002-identity.ts';
import * as payments from './0004-payments.ts';
import * as orders from './0003-orders.ts';
import * as locations from './0005-rider-locations.ts';
import * as dispatch from './0006-dispatch.ts';
import * as assignments from './0007-assignments.ts';
import * as tracking from './0008-tracking.ts';
import * as eta from './0009-eta.ts';

import * as batching from './0010-batching.ts';
import * as routeTracking from './0011-route-tracking.ts';
import * as rateLimits from './0012-rate-limits.ts';
import * as demoSessions from './0013-demo-sessions.ts';
import * as aiReservations from './0014-ai-reservations.ts';

const provider: MigrationProvider = {
  async getMigrations() {
    return {
      '0001_postgis': {
        async up(db: Kysely<unknown>) {
          await sql`CREATE EXTENSION IF NOT EXISTS postgis`.execute(db);
        },
      },
      '0002_identity': identity,
      '0003_orders': orders,
      '0004_payments': payments,
      '0005_rider_locations': locations,
      '0006_dispatch': dispatch,
      '0007_assignments': assignments,
      '0008_tracking': tracking,
      '0009_eta': eta,
      '0010_batching': batching,
      '0011_route_tracking': routeTracking,
      '0012_rate_limits': rateLimits,
      '0013_demo_sessions': demoSessions,
      '0014_ai_reservations': aiReservations,
    };
  },
};

export function createMigrator(db: Kysely<DatabaseTables>) {
  return new Migrator({ db, provider });
}

export function migrateToLatest(db: Kysely<DatabaseTables>) {
  return createMigrator(db).migrateToLatest();
}
