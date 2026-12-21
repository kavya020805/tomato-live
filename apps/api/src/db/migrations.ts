import { type Kysely, sql } from 'kysely';
import { Migrator, type MigrationProvider } from 'kysely/migration';

const provider: MigrationProvider = {
  async getMigrations() {
    return {
      '0001_postgis': {
        async up(db: Kysely<unknown>) {
          await sql`CREATE EXTENSION IF NOT EXISTS postgis`.execute(db);
        },
      },
    };
  },
};

export function migrateToLatest(db: Kysely<unknown>) {
  return new Migrator({ db, provider }).migrateToLatest();
}
