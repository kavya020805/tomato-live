import { ConfigError, dispatchConfig, readDatabaseUrl } from './config.ts';
import { openDatabase } from './db/database.ts';
import { startWorker } from './dispatch/worker.ts';
import { createLogger } from './logger.ts';

const log = createLogger(process.env.LOG_LEVEL === 'debug' ? 'debug' : 'info');
try {
  const config = dispatchConfig(process.env);
  const db = openDatabase(readDatabaseUrl(process.env.DATABASE_URL), log);
  try {
    const worker = startWorker(db, config, log);
    await new Promise<void>((resolve) => {
      process.once('SIGTERM', () => resolve());
      process.once('SIGINT', () => resolve());
    });
    await worker.stop();
  } finally {
    await db.destroy();
  }
} catch (err) {
  if (err instanceof ConfigError) log.fatal(err.message);
  else log.fatal({ err }, 'Dispatch worker failed');
  process.exitCode = 1;
}
