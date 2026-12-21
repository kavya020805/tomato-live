import { ConfigError, readDatabaseUrl } from '../config.ts';
import { createLogger } from '../logger.ts';
import { openDatabase } from './database.ts';
import { migrateToLatest } from './migrations.ts';

const logger = createLogger('info');

try {
  const db = openDatabase(
    readDatabaseUrl(process.env.DATABASE_URL),
    logger,
    60_000,
  );
  try {
    const result = await migrateToLatest(db);
    for (const migration of result.results ?? []) {
      logger.info({ migration }, 'Migration result');
    }
    if (result.error) throw result.error;
    logger.info('Database migrations are up to date');
  } finally {
    await db.destroy();
  }
} catch (err) {
  if (err instanceof ConfigError) {
    logger.error(err.message);
  } else {
    logger.error({ err }, 'Database migration failed');
  }
  process.exitCode = 1;
}
