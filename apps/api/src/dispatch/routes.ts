import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { acceptOffer } from './accept.ts';
import { errorResponse, sendError } from '../http-errors.ts';
import {
  authenticate,
  requireOwner,
  requireRoles,
  unauthorized,
} from '../identity/auth.ts';
import { uuidSchema } from '../identity/model.ts';
import { limited } from '../rate-limit/schema.ts';

import type { Policy } from '../batching/planner.ts';

const closed = { additionalProperties: false };
export function registerOffers(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
  policy: Policy | null,
) {
  app.get<{ Params: { id: string } }>(
    '/api/riders/:id/offers',
    {
      onRequest: [
        authenticate(db),
        app.limits.guard('offer_read'),
        requireRoles('RIDER'),
      ],
      schema: {
        tags: ['Offers'],
        summary: 'List your pending, unexpired offers in creation order',
        security: [{ bearerAuth: [] }],
        params: Type.Object({ id: uuidSchema }, closed),
        querystring: Type.Object({}, closed),
        response: {
          200: Type.Object(
            {
              offers: Type.Array(
                Type.Object(
                  { offer_id: uuidSchema, order_id: uuidSchema },
                  closed,
                ),
              ),
            },
            closed,
          ),
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          429: limited,
          500: errorResponse,
        },
      },
    },
    async (request, reply) => {
      const id = request.params.id.toLowerCase();
      const denied = requireOwner(request, reply, id);
      if (denied) return denied;
      const offers = await sql<{ offer_id: string; order_id: string }>`
      SELECT d.offer_id, d.order_id FROM dispatch_offers d
      JOIN dispatch_requests q ON q.order_id = d.order_id
      JOIN orders o ON o.id = q.order_id
      WHERE d.rider_id = ${id} AND d.state = 'PENDING' AND d.expires_at > clock_timestamp()
        AND q.invalidated_at IS NULL AND q.assigned_at IS NULL AND q.ready_sequence = o.version
        AND o.status = 'READY' AND o.payment_status = 'SUCCEEDED'
      ORDER BY d.created_at, d.offer_id
    `.execute(db);
      return { offers: offers.rows };
    },
  );

  app.post<{ Params: { id: string; offerId: string } }>(
    '/api/riders/:id/offers/:offerId/accept',
    {
      onRequest: [
        authenticate(db),
        app.limits.guard('offer_accept'),
        requireRoles('RIDER'),
        async (request) => {
          if (
            request.headers['content-length'] === '0' &&
            !request.headers['transfer-encoding']
          )
            delete request.headers['content-type'];
        },
      ],
      preValidation: async (request) => {
        if (request.body === undefined) request.body = {};
      },
      bodyLimit: 1024,
      schema: {
        tags: ['Offers'],
        summary:
          'Accept your pending offer or acknowledge your active assignment',
        description:
          'Omit the body or send {}. First acceptance requires a fresh rider location and a paid READY order before the database deadline. The order stays READY. Active retries return the same result, even after the deadline.',
        security: [{ bearerAuth: [] }],
        params: Type.Object({ id: uuidSchema, offerId: uuidSchema }, closed),
        querystring: Type.Object({}, closed),
        body: Type.Object({}, closed),
        response: {
          200: Type.Object(
            {
              offer_id: uuidSchema,
              order_id: uuidSchema,
              rider_id: uuidSchema,
              status: Type.Literal('ACCEPTED'),
            },
            closed,
          ),
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          404: errorResponse,
          409: errorResponse,
          413: errorResponse,
          415: errorResponse,
          429: limited,
          500: errorResponse,
        },
      },
    },
    async (request, reply) => {
      const rider = request.params.id.toLowerCase();
      const denied = requireOwner(request, reply, rider);
      if (denied) return denied;
      const result = await acceptOffer(
        db,
        rider,
        request.params.offerId.toLowerCase(),
        policy,
        (batching) => request.log.info({ batching }, 'Batch decision'),
      );
      if (result === 'inactive') return unauthorized(reply);
      if (result === 'missing')
        return sendError(reply, 404, 'OFFER_NOT_FOUND', 'Offer not found.');
      if (result === 'conflict')
        return sendError(
          reply,
          409,
          'OFFER_UNAVAILABLE',
          'Offer cannot be accepted.',
        );
      return result;
    },
  );
}
