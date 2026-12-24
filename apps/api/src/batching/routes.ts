import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { errorResponse } from '../http-errors.ts';
import { authenticate, requireOwner, requireRoles } from '../identity/auth.ts';
import { uuidSchema } from '../identity/model.ts';
import { limited } from '../rate-limit/schema.ts';
import type { Point, Stop } from './planner.ts';
import { point } from './service.ts';

const closed = { additionalProperties: false };
const stop = Type.Object(
  {
    order_id: uuidSchema,
    type: Type.Union([Type.Literal('PICKUP'), Type.Literal('DELIVERY')]),
    lat: Type.Number({ minimum: -90, maximum: 90 }),
    lng: Type.Number({ minimum: -180, maximum: 180 }),
  },
  closed,
);

type Row = {
  order_id: string;
  pickup: Point;
  delivery: Point;
  route_id: string | null;
  order_a: string;
  order_b: string;
  stops: Stop[];
  version: number;
  meters: number;
  seconds: number;
  updated_at: Date;
};

// Resolve every destination from the same snapshot as live ownership.
export function guidance(rider: string) {
  return sql<Row>`
    SELECT o.id AS order_id, r.id AS route_id, r.order_a, r.order_b, r.version,
      r.stops, r.meters, r.seconds, r.updated_at,
      ${point('o.pickup_location')} AS pickup,
      ${point('o.delivery_location')} AS delivery
    FROM dispatch_offers d JOIN orders o ON o.id=d.order_id
    LEFT JOIN rider_routes r ON r.rider_id=d.rider_id AND r.state='ACTIVE'
      AND o.id IN (r.order_a,r.order_b)
    WHERE d.rider_id=${rider} AND d.slot_limit IS NOT NULL AND d.state='ACCEPTED'
      AND o.status IN ('READY','PICKED_UP')
    ORDER BY d.slot
  `;
}

export function registerRoute(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
) {
  app.get<{ Params: { id: string } }>(
    '/api/riders/:id/route',
    {
      onRequest: [
        authenticate(db),
        app.limits.guard('route_read'),
        requireRoles('RIDER'),
      ],
      schema: {
        tags: ['Offers'],
        security: [{ bearerAuth: [] }],
        summary: 'Read your active two-order route',
        description:
          'Only confirmed assignments appear. ACTIVE guidance is advisory. INDEPENDENT lists assignments without a shared plan. NONE means no assignments. Estimates are geographical and reflect the last planning event.',
        params: Type.Object({ id: uuidSchema }, closed),
        querystring: Type.Object({}, closed),
        response: {
          200: Type.Object(
            {
              rider_id: uuidSchema,
              state: Type.Union([
                Type.Literal('ACTIVE'),
                Type.Literal('INDEPENDENT'),
                Type.Literal('NONE'),
              ]),
              intelligent_batch: Type.Boolean(),
              order_ids: Type.Array(uuidSchema),
              route_id: Type.Union([uuidSchema, Type.Null()]),
              version: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
              stops: Type.Array(stop),
              next_stop: Type.Union([stop, Type.Null()]),
              remaining_meters: Type.Union([
                Type.Integer({ minimum: 0 }),
                Type.Null(),
              ]),
              remaining_seconds: Type.Union([
                Type.Integer({ minimum: 0 }),
                Type.Null(),
              ]),
              planned_at: Type.Union([
                Type.String({ format: 'date-time' }),
                Type.Null(),
              ]),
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
      const rider_id = request.params.id.toLowerCase();
      const denied = requireOwner(request, reply, rider_id);
      if (denied) return denied;
      const { rows } = await guidance(rider_id).execute(db);
      const order_ids = rows.map((row) => row.order_id);
      const route = rows[0];
      if (
        !route?.route_id ||
        rows.length !== 2 ||
        rows[1]?.route_id !== route.route_id
      )
        return {
          rider_id,
          order_ids,
          state: rows.length ? 'INDEPENDENT' : 'NONE',
          intelligent_batch: false,
          route_id: null,
          version: null,
          stops: [],
          next_stop: null,
          remaining_meters: null,
          remaining_seconds: null,
          planned_at: null,
        };
      const stops = route.stops.map((label) => {
        const id = label.endsWith('A') ? route.order_a : route.order_b;
        const row = rows.find((item) => item.order_id === id)!;
        return label.startsWith('P')
          ? { order_id: id, type: 'PICKUP', ...row.pickup }
          : { order_id: id, type: 'DELIVERY', ...row.delivery };
      });
      return {
        rider_id,
        order_ids,
        state: 'ACTIVE',
        intelligent_batch: true,
        route_id: route.route_id,
        version: route.version,
        stops,
        next_stop: stops[0],
        remaining_meters: Math.round(route.meters),
        remaining_seconds: Math.ceil(route.seconds),
        planned_at: route.updated_at.toISOString(),
      };
    },
  );
}
