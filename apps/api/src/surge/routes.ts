import type { Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { errorResponse, sendError } from '../http-errors.ts';
import { authenticate, requireRoles, unauthorized } from '../identity/auth.ts';
import { limited } from '../rate-limit/schema.ts';
import { readPressure } from './evidence.ts';
import { pressureFilters, pressurePage, pressurePageSchema } from './page.ts';
import { fresh } from './policy.ts';

export function registerSurge(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
  enabled: boolean,
) {
  app.get<{ Querystring: Static<typeof pressureFilters> }>(
    '/api/admin/surge',
    {
      onRequest: [
        authenticate(db),
        app.limits.guard('admin'),
        requireRoles('ADMIN'),
      ],
      schema: {
        tags: ['Support'],
        security: [{ bearerAuth: [] }],
        summary: 'Review waiting demand and neighbourhood capacity',
        querystring: pressureFilters,
        response: {
          200: pressurePageSchema,
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          429: limited,
          500: errorResponse,
          503: errorResponse,
        },
      },
    },
    async (req, reply) => {
      const snapshot = await readPressure(db).catch(() => undefined);
      if (Date.now() >= req.tokenExpiresAt) return unauthorized(reply);
      if (!snapshot || !fresh(snapshot))
        return sendError(
          reply,
          503,
          'SURGE_UNAVAILABLE',
          'Pressure evidence is unavailable.',
        );
      return pressurePage(snapshot, enabled, req.query);
    },
  );
}
