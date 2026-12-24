import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { errorResponse, sendError } from '../http-errors.ts';
import { authenticate, requireRoles, unauthorized } from '../identity/auth.ts';
import { limited } from '../rate-limit/schema.ts';
import { readPressure } from './evidence.ts';
import { fresh, levels, policyVersion } from './policy.ts';

const level = Type.Union(levels.map((l) => Type.Literal(l)));
const id = Type.String({ pattern: '^-?[0-9]{1,4}:-?[0-9]{1,4}:-?[0-9]{1,4}$' });
const filters = Type.Object(
  {
    after: Type.Optional(id),
    level: Type.Optional(level),
    limit: Type.Optional(Type.String({ pattern: '^([1-9]|[1-4][0-9]|50)$' })),
  },
  { additionalProperties: false },
);
const count = Type.Integer({ minimum: 0 });
const zone = Type.Object({
  zone_id: id,
  waiting_orders: count,
  due_orders: count,
  online_riders: count,
  effective_available_slots: count,
  pressure_ratio: Type.Number(),
  level,
  no_supply: Type.Boolean(),
  oldest_wait_seconds: count,
  priority_boost_seconds: count,
});
const page = Type.Object({
  enabled: Type.Boolean(),
  policy_version: Type.Literal(policyVersion),
  as_of: Type.String({ format: 'date-time' }),
  snapshot_age_seconds: Type.Number(),
  total_waiting_orders: count,
  unique_available_slots: count,
  online_riders: count,
  zones: Type.Array(zone),
  next_after: Type.Union([id, Type.Null()]),
});

export function registerSurge(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
  enabled: boolean,
) {
  app.get<{ Querystring: Static<typeof filters> }>(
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
        querystring: filters,
        response: {
          200: page,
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
      const { level, after, limit = '20' } = req.query;
      const filtered = snapshot.zones.filter(
        (z) => (!level || z.level === level) && (!after || z.zone_id > after),
      );
      const zones = filtered.slice(0, Number(limit));
      return {
        enabled,
        policy_version: policyVersion,
        as_of: snapshot.as_of.toISOString(),
        snapshot_age_seconds: (performance.now() - snapshot.started) / 1000,
        total_waiting_orders: snapshot.total_waiting_orders,
        unique_available_slots: snapshot.unique_available_slots,
        online_riders: snapshot.online_riders,
        zones,
        next_after:
          filtered.length > zones.length ? zones.at(-1)!.zone_id : null,
      };
    },
  );
}
