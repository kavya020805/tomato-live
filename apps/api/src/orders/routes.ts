import type { Static } from '@sinclair/typebox';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { errorResponse, sendError } from '../http-errors.ts';
import { authenticate, requireRoles } from '../identity/auth.ts';
import { limited } from '../rate-limit/schema.ts';
import { OrderError } from './policy.ts';
import {
  createBody,
  createHeaders,
  orderParams,
  orderQuery,
  orderResponse,
  orderReadResponse,
  statusBody,
} from './schemas.ts';
import { createOrder, readOrder, transitionOrder } from './service.ts';

function principal(request: FastifyRequest) {
  if (!request.principal)
    throw new Error('Authentication hook did not set the principal');
  return request.principal;
}

const shared = {
  tags: ['Orders'],
  security: [{ bearerAuth: [] }],
  querystring: orderQuery,
};
const readResponses = {
  200: orderResponse,
  400: errorResponse,
  401: errorResponse,
  403: errorResponse,
  404: errorResponse,
  429: limited,
  500: errorResponse,
};
const writeResponses = {
  ...readResponses,
  409: errorResponse,
  413: errorResponse,
  415: errorResponse,
};

export function registerOrderRoutes(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
) {
  const auth = authenticate(db);
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof OrderError)) throw error;
    return sendError(reply, error.statusCode, error.code, error.message);
  });

  app.post<{
    Body: Static<typeof createBody>;
    Headers: Static<typeof createHeaders>;
  }>(
    '/api/orders',
    {
      onRequest: [
        auth,
        app.limits.guard('order_create'),
        requireRoles('CUSTOMER'),
      ],
      bodyLimit: 32 * 1024,
      schema: {
        ...shared,
        summary: 'Place an order as the authenticated customer',
        description:
          'Places one PENDING payment order. Prices are integer INR paise. Supply priced items or a mock total. Pickup comes from the active restaurant profile. Delivery defaults to the customer profile. An equivalent retry returns the original PLACED response with 200. A different payload using the same key returns IDEMPOTENCY_CONFLICT.',
        body: createBody,
        headers: createHeaders,
        response: { ...writeResponses, 201: orderResponse },
      },
    },
    async (request, reply) => {
      const raw = request.raw.rawHeaders;
      const keyHeaders = raw.filter(
        (value, index) =>
          index % 2 === 0 && value.toLowerCase() === 'idempotency-key',
      );
      const key = request.headers['idempotency-key'];
      if (keyHeaders.length > 1 || /[^A-Za-z0-9._~-]/.test(key))
        throw new OrderError(
          'VALIDATION_ERROR',
          'Supply exactly one valid Idempotency-Key.',
        );
      const result = await createOrder(
        db,
        principal(request).id,
        key,
        request.body,
      );
      return reply.code(result.replayed ? 200 : 201).send(result.order);
    },
  );

  app.get<{ Params: Static<typeof orderParams> }>(
    '/api/orders/:id',
    {
      onRequest: [auth, app.limits.guard('order_read')],
      schema: {
        ...shared,
        summary: 'Read an order’s current state',
        description:
          'Available to the owning customer, owning restaurant and admins. Riders require a verified active assignment. Foreign orders return 404. The owning customer receives the current delivery ETA and its heuristic uncertainty.',
        params: orderParams,
        response: { ...readResponses, 200: orderReadResponse },
      },
    },
    (request) => readOrder(db, request.params.id, principal(request)),
  );

  app.post<{
    Params: Static<typeof orderParams>;
    Body: Static<typeof statusBody>;
  }>(
    '/api/orders/:id/status',
    {
      onRequest: [auth, app.limits.guard('order_status')],
      bodyLimit: 2048,
      schema: {
        ...shared,
        summary: 'Apply a legal order state transition',
        description:
          'PLACED → ACCEPTED → READY requires the owning restaurant and successful payment for both steps. READY → PICKED_UP → DELIVERED requires a verified assigned rider. Customers may cancel PLACED, restaurants may cancel PLACED or ACCEPTED, and admins may also cancel READY with a required reason. Owner scope applies. DELIVERED and CANCELLED are terminal. Illegal transitions return 409. Riders lose access at delivery or cancellation. Only active assignments include rider_id.',
        params: orderParams,
        body: statusBody,
        response: writeResponses,
      },
    },
    (request) =>
      transitionOrder(
        db,
        request.params.id,
        principal(request),
        request.body.status,
        request.body.reason,
        (batching) => request.log.info({ batching }, 'Route updated'),
      ),
  );
}
