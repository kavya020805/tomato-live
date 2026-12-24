import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { errorResponse, sendError } from '../http-errors.ts';
import { authenticate, requireOwner, requireRoles } from '../identity/auth.ts';
import { uuidSchema } from '../identity/model.ts';
import { limited } from '../rate-limit/schema.ts';
import { maxDelaySeconds, maxSkewSeconds, recordLocation } from './service.ts';

const closed = { additionalProperties: false };
const coordinates = {
  lat: Type.Number({ minimum: -90, maximum: 90 }),
  lng: Type.Number({ minimum: -180, maximum: 180 }),
};
const body = Type.Object(
  {
    ...coordinates,
    observed_at: Type.Optional(
      Type.String({
        format: 'date-time',
        pattern:
          '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,3})?Z$',
      }),
    ),
  },
  { ...closed, examples: [{ lat: 23.0225, lng: 72.5714 }] },
);

export function registerLocationRoute(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
) {
  app.post<{ Params: { id: string }; Body: Static<typeof body> }>(
    '/api/riders/:id/location',
    {
      onRequest: [
        authenticate(db),
        app.limits.guard('location'),
        requireRoles('RIDER'),
      ],
      bodyLimit: 1024,
      schema: {
        tags: ['Rider location'],
        security: [{ bearerAuth: [] }],
        summary: 'Update the authenticated rider’s current WGS 84 position',
        description: `Send lat and lng every five seconds. Optional observed_at is UTC (Z), up to millisecond precision. More than ${maxSkewSeconds}s ahead returns 400. Older than ${maxDelaySeconds}s or not newer than the last observation (receipt if omitted) returns 409 without refreshing the 60-second online window.`,
        params: Type.Object({ id: uuidSchema }, closed),
        querystring: Type.Object({}, closed),
        body,
        response: {
          200: Type.Object(
            {
              rider_id: uuidSchema,
              ...coordinates,
              received_at: Type.String({ format: 'date-time' }),
              online: Type.Boolean(),
            },
            closed,
          ),
          400: errorResponse,
          401: errorResponse,
          403: errorResponse,
          409: errorResponse,
          413: errorResponse,
          415: errorResponse,
          429: limited,
          500: errorResponse,
        },
      },
    },
    async (request, reply) => {
      const id = request.params.id.toLowerCase();
      const denied = requireOwner(request, reply, id);
      if (denied) return denied;
      const { lat, lng, observed_at } = request.body;
      const observed = observed_at === undefined ? null : new Date(observed_at);
      if (
        observed &&
        (!Number.isFinite(observed.getTime()) ||
          observed.toISOString().slice(0, 19) !== observed_at?.slice(0, 19))
      ) {
        return sendError(
          reply,
          400,
          'VALIDATION_ERROR',
          'Invalid observation time.',
        );
      }
      const result = await recordLocation(db, id, { lat, lng }, observed);
      if (result.future)
        return sendError(
          reply,
          400,
          'VALIDATION_ERROR',
          'Observation time is too far ahead.',
        );
      if (!result.received_at)
        return sendError(
          reply,
          409,
          'STALE_LOCATION',
          'A newer observation is required.',
        );
      return {
        rider_id: id,
        lat,
        lng,
        received_at: result.received_at.toISOString(),
        online: true,
      };
    },
  );
}
