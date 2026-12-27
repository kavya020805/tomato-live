import { text } from 'node:stream/consumers';
import { ConfigError, readDatabaseUrl } from '../config.ts';
import { openDatabase } from '../db/database.ts';
import { createLogger } from '../logger.ts';
import { changeOperator, readOperatorRequest } from './operator.ts';

const logger = createLogger('info');

// Standard input keeps the login and the hash out of the process list, the
// shell history and the container settings.
try {
  const request = readOperatorRequest(await text(process.stdin));
  const db = openDatabase(readDatabaseUrl(process.env.DATABASE_URL), logger);
  try {
    const result = await changeOperator(db, request);
    logger.info({ result }, 'Administrator changed');
  } finally {
    await db.destroy();
  }
} catch (err) {
  if (err instanceof ConfigError) logger.error(err.message);
  else logger.error({ err }, 'Administrator command failed');
  process.exitCode = 1;
}
