import { type Kysely, sql } from 'kysely';
import { Migrator, type MigrationProvider } from 'kysely/migration';
import type { IdentityTables } from '../identity/model.ts';
import * as identity from './0002-identity.ts';

const provider: MigrationProvider = {
  async getMigrations() {
    return {
      '0001_postgis': {
        async up(db: Kysely<unknown>) {
          await sql`CREATE EXTENSION IF NOT EXISTS postgis`.execute(db);
        },
      },
      '0002_identity': identity,
    };
  },
};

export function createMigrator(db: Kysely<IdentityTables>) {
  return new Migrator({ db, provider });
}

export function migrateToLatest(db: Kysely<IdentityTables>) {
  return createMigrator(db).migrateToLatest();
}
