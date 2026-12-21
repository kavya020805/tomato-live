import type { FastifyInstance } from 'fastify';
import { createApp } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createLogger } from './logger.ts';

let app: FastifyInstance | undefined;
let logger = createLogger('info');
let closing = false;

async function shutdown(signal: NodeJS.Signals) {
  if (closing || !app) return;
  closing = true;
  logger.info({ signal }, 'Stopping API');
  try {
    await app.close();
  } catch (err) {
    logger.error({ err }, 'API shutdown failed');
    process.exitCode = 1;
  }
}

try {
  const config = loadConfig(process.env);
  logger = createLogger(config.logLevel);
  app = createApp(config, { logger });
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await app.listen({ host: config.host, port: config.port });
} catch (err) {
  if (err instanceof ConfigError) {
    logger.fatal(err.message);
  } else {
    logger.fatal({ err }, 'API startup failed');
  }
  await shutdown('SIGTERM');
  process.exitCode = 1;
}
