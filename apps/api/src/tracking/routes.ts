import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { etaExample } from '../eta/schema.ts';
import { errorResponse, sendError } from '../http-errors.ts';
import { authenticate, requireRoles } from '../identity/auth.ts';
import { orderParams, orderQuery } from '../orders/schemas.ts';
import { limited } from '../rate-limit/schema.ts';
import { maxCursorLength, parseCursor } from './events.ts';
import type { TrackingGateway } from './gateway.ts';

const headers = Type.Object({
  'last-event-id': Type.Optional(Type.String({ maxLength: maxCursorLength })),
});

export function registerTrackingRoute(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
  gateway: TrackingGateway,
) {
  app.get<{
    Params: Static<typeof orderParams>;
    Headers: Static<typeof headers>;
  }>(
    '/api/orders/:id/track',
    {
      exposeHeadRoute: false,
      onRequest: [
        authenticate(db),
        app.limits.guard('tracking'),
        requireRoles('CUSTOMER'),
      ],
      schema: {
        tags: ['Orders'],
        summary: 'Track an order as its owner over Server-Sent Events',
        description:
          'Bearer-authenticated fetch stream. A valid order cursor replays later lifecycle events before the current snapshot, including ETA. An eta event reports meaningful changes. Terminal lifecycle events carry the final ETA and close the stream.',
        security: [{ bearerAuth: [] }],
        params: orderParams,
        querystring: orderQuery,
        headers,
        response: {
          200: {
            description:
              'SSE frames with JSON data, lifecycle cursor IDs and heartbeat comments.',
            content: {
              'text/event-stream': {
                schema: Type.String(),
                example: `event: eta\ndata: ${JSON.stringify({
                  order_id: '74abe624-d214-4de2-92b4-a0f005754203',
                  eta: etaExample,
                })}\n\n`,
              },
            },
          },
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
          429: limited,
          503: errorResponse,
          500: errorResponse,
        },
      },
    },
    async (request, reply) => {
      const actor = request.principal;
      if (!actor) throw new Error('Missing tracking principal');
      const last = request.headers['last-event-id'];
      const cursor = last ? parseCursor(last) : null;
      if (last && !cursor)
        return sendError(
          reply,
          400,
          'VALIDATION_ERROR',
          'The tracking cursor is invalid.',
        );
      await gateway.subscribe(
        reply,
        { orderId: request.params.id.toLowerCase(), actorId: actor.id },
        request.tokenExpiresAt,
        cursor,
      );
      return reply;
    },
  );
}
