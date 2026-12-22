import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { errorResponse } from '../http-errors.ts';
import { authenticate, requireOwner, requireRoles } from '../identity/auth.ts';
import { uuidSchema } from '../identity/model.ts';

const closed = { additionalProperties: false };
export function registerOffers(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
) {
  app.get<{ Params: { id: string } }>(
    '/api/riders/:id/offers',
    {
      onRequest: [authenticate(db), requireRoles('RIDER')],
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
        AND q.invalidated_at IS NULL AND q.ready_sequence = o.version
        AND o.status = 'READY' AND o.payment_status = 'SUCCEEDED'
      ORDER BY d.created_at, d.offer_id
    `.execute(db);
      return { offers: offers.rows };
    },
  );
}
