import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import jwt from '@fastify/jwt';
import rateLimit from '@fastify/rate-limit';
import { Type } from '@sinclair/typebox';
import type { AppConfig } from './config.ts';
import { registerDemo, registerDemoStatus } from './demo/routes.ts';
import { createDatabase, type AppDatabase } from './db/database.ts';
import {
  errorResponse,
  registerErrorHandlers,
  sendError,
} from './http-errors.ts';
import { createLogger } from './logger.ts';
import { jwtOptions } from './identity/auth.ts';
import { registerEvaluationRoute } from './identity/evaluation.ts';
import { registerIdentityRoutes } from './identity/routes.ts';
import { registerOffers } from './dispatch/routes.ts';
import { registerRoute } from './batching/routes.ts';
import { registerLocationRoute } from './location/routes.ts';
import { registerPaymentRoute } from './payments/routes.ts';
import { registerOrderRoutes } from './orders/routes.ts';
import { createBudget } from './support/budget.ts';
import { createInference, type InferenceOptions } from './support/inference.ts';
import { createLimiter } from './rate-limit/limiter.ts';
import { registerSurge } from './surge/routes.ts';
import { registerSupport } from './support/routes.ts';
import { TrackingGateway } from './tracking/gateway.ts';
import { registerTrackingRoute } from './tracking/routes.ts';

export function createApp(
  config: AppConfig,
  options?: {
    database?: AppDatabase;
    inference?: InferenceOptions;
    logger?: ReturnType<typeof createLogger>;
    stopWorker?: () => Promise<void> | undefined;
  },
) {
  const logger: FastifyBaseLogger =
    options?.logger ?? createLogger(config.logLevel);
  const app = Fastify({
    loggerInstance: logger,
    requestIdHeader: false,
    // Forwarded addresses count only when the connecting peer is listed.
    trustProxy: config.trustedProxies.length ? config.trustedProxies : false,
    logController: new Fastify.LogController({
      requestIdLogLabel: 'request_id',
    }),
    genReqId: () => randomUUID(),
    bodyLimit: 64 * 1024,
    requestTimeout: 15_000,
    ajv: {
      customOptions: {
        coerceTypes: false,
        removeAdditional: false,
        useDefaults: false,
      },
    },
  });
  const database =
    options?.database ?? createDatabase(config.databaseUrl, app.log);
  if (config.supportAI.state === 'misconfigured')
    logger.warn('Invalid support AI configuration, using local answers');
  const inference = createInference(
    config.supportAI,
    createBudget(database.db, config),
    {
      observe: (trace) => logger.info({ support: trace }, 'Support inference'),
      ...options?.inference,
    },
  );
  const tracking = new TrackingGateway(database.db, config.tracking, app.log);

  const limits = createLimiter(database.db, config, app.log);

  app.decorate('limits', limits);
  app.addHook('onReady', async () => limits.start());
  app.decorateRequest('principal', null);
  app.decorateRequest('tokenExpiresAt', 0);
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-request-id', request.id);
  });
  // server.close() sweeps sockets already idle at shutdown. A response in
  // flight can become idle later, with a long-lived keep-alive client.
  let draining = false;
  app.addHook('preClose', async () => {
    draining = true;
    inference.stop();
    await Promise.all([
      tracking.stop(),
      limits.stop(),
      options?.stopWorker?.(),
    ]);
  });
  app.addHook('onResponse', async () => {
    if (draining) setImmediate(() => app.server.closeIdleConnections());
  });
  app.addHook('onClose', async () => {
    await database.close();
  });
  registerErrorHandlers(app);

  app.register(swagger, {
    transformObject: (document) => {
      if (!('openapiObject' in document)) return document.swaggerObject;
      // Fastify Swagger marks every body required, even with a preValidation default.
      const body =
        document.openapiObject.paths?.[
          '/api/riders/{id}/offers/{offerId}/accept'
        ]?.post?.requestBody;
      if (body && !('$ref' in body)) body.required = false;
      return document.openapiObject;
    },
    openapi: {
      info: {
        title: 'Tomato Live API',
        version: '0.1.0',
        description:
          'Tomato Live service probes, actor authentication, evaluation provisioning, rider locations and offers, orders, signed payments and deterministic support.',
      },
      tags: [
        {
          name: 'Support',
          description: 'Order questions and operational delays',
        },
        { name: 'Offers', description: 'Current rider offers' },
        { name: 'Rider location', description: 'Current rider position' },
        { name: 'Payments', description: 'Signed payment notifications' },
        {
          name: 'Identity',
          description: 'Actor authentication and authorized reads',
        },
        {
          name: 'Orders',
          description: 'Idempotent order creation and authorized lifecycle',
        },
        {
          name: 'Demonstration',
          description: 'Isolated guided demonstrations',
        },
        ...(config.enableEvalEndpoints
          ? [
              {
                name: 'Evaluation',
                description: 'Evaluation actor provisioning',
              },
            ]
          : []),
      ],
      components: {
        securitySchemes: {
          bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        },
      },
    },
  });
  app.register(swaggerUi, { routePrefix: '/docs', staticCSP: true });
  app.register(jwt, jwtOptions(config));
  app.register(rateLimit, { global: false });

  // Register routes after Swagger so its onRoute hook can discover them.
  app.register(async (routes) => {
    await registerIdentityRoutes(routes, database.db);
    registerOffers(routes, database.db, config.dispatch.batching);
    registerRoute(routes, database.db);
    routes.register(async (support) =>
      registerSupport(support, database.db, inference),
    );
    registerSurge(routes, database.db, !!config.dispatch.surge);
    registerLocationRoute(routes, database.db);
    registerTrackingRoute(routes, database.db, tracking);
    routes.register(async (orders) => registerOrderRoutes(orders, database.db));
    routes.register(async (payments) =>
      registerPaymentRoute(payments, database.db, config),
    );
    if (config.enableEvalEndpoints)
      registerEvaluationRoute(routes, database.db);
    registerDemoStatus(routes, config);
    if (config.demo) registerDemo(routes, database.db, config, config.demo);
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
