import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { Type } from '@sinclair/typebox';
import type { AppConfig } from './config.ts';
import {
  createReadinessDatabase,
  type ReadinessDatabase,
} from './db/database.ts';
import {
  errorResponse,
  registerErrorHandlers,
  sendError,
} from './http-errors.ts';
import { createLogger } from './logger.ts';

export function createApp(
  config: AppConfig,
  options?: {
    database?: ReadinessDatabase;
    logger?: ReturnType<typeof createLogger>;
  },
) {
  const logger: FastifyBaseLogger =
    options?.logger ?? createLogger(config.logLevel);
  const app = Fastify({
    loggerInstance: logger,
    requestIdHeader: false,
    logController: new Fastify.LogController({
      requestIdLogLabel: 'request_id',
    }),
    genReqId: () => randomUUID(),
    bodyLimit: 64 * 1024,
    requestTimeout: 15_000,
  });
  const database =
    options?.database ?? createReadinessDatabase(config.databaseUrl, app.log);

  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
  app.addHook('onClose', async () => {
    await database.close();
  });
  registerErrorHandlers(app);

  app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        version: '0.1.0',
        description: 'Phase 0 service probes.',
      },
    },
  });
  app.register(swaggerUi, { routePrefix: '/docs', staticCSP: true });

  // Register routes after Swagger so its onRoute hook can discover them.
  app.register(async (routes) => {
    routes.get(
      '/health',
      {
        schema: {
          summary: 'Process liveness',
          response: { 200: Type.Object({ status: Type.Literal('ok') }) },
        },
      },
      async () => ({ status: 'ok' }),
    );

    routes.get(
      '/ready',
      {
        schema: {
          summary: 'PostgreSQL and PostGIS readiness',
          response: {
            200: Type.Object({ status: Type.Literal('ready') }),
            503: errorResponse,
          },
        },
      },
      async (request, reply) => {
        try {
          if (await database.check()) return { status: 'ready' };
          request.log.warn('PostGIS is not available');
        } catch (err) {
          request.log.warn({ err }, 'Database readiness check failed');
        }
        return sendError(
          reply,
          503,
          'DATABASE_UNAVAILABLE',
          'The database is not ready.',
        );
      },
    );
  });

  return app;
}
