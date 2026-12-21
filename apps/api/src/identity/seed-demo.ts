import { ConfigError, readDatabaseUrl } from '../config.ts';
import { openDatabase } from '../db/database.ts';
import { createLogger } from '../logger.ts';
import { seedDemoAccounts } from './demo-accounts.ts';

const logger = createLogger('info');

try {
  const db = openDatabase(readDatabaseUrl(process.env.DATABASE_URL), logger);
  try {
    const created = await seedDemoAccounts(db, process.env);
    logger.info({ created }, 'Demo seed complete');
  } finally {
    await db.destroy();
  }
} catch (err) {
  if (err instanceof ConfigError) logger.error(err.message);
  else logger.error({ err }, 'Demo seed failed');
  process.exitCode = 1;
}
