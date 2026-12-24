import { randomUUID } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import { errorResponse, sendError } from '../http-errors.ts';
import { limited, undecided } from '../rate-limit/schema.ts';
import { insertActors, type NewActor } from './actors.ts';
import { issueToken } from './auth.ts';
import type { DatabaseTables } from '../db/database.ts';
import { maxRiderCapacity, uuidSchema } from './model.ts';

const maxTotal = 1_000;
const body = Type.Object(
  {
    riders: Type.Integer({ minimum: 0, maximum: 250 }),
    restaurants: Type.Integer({ minimum: 0, maximum: 100 }),
    customers: Type.Integer({ minimum: 0, maximum: 750 }),
    near: Type.Object(
      {
        lat: Type.Number({ minimum: -90, maximum: 90 }),
        lng: Type.Number({ minimum: -180, maximum: 180 }),
      },
      { additionalProperties: false },
    ),
    rider_capacity: Type.Integer({ minimum: 1, maximum: maxRiderCapacity }),
  },
  {
    additionalProperties: false,
    examples: [
      {
        riders: 100,
        restaurants: 10,
        customers: 300,
        near: { lat: 23.0225, lng: 72.5714 },
        rider_capacity: 2,
      },
    ],
  },
);

const tokenActor = Type.Object({ id: uuidSchema, token: Type.String() });
const provisioned = Type.Object({
  riders: Type.Array(
    Type.Object({ ...tokenActor.properties, capacity: Type.Integer() }),
  ),
  restaurants: Type.Array(tokenActor),
  customers: Type.Array(tokenActor),
});

export function provisionActors(
  db: Kysely<DatabaseTables>,
  input: Static<typeof body>,
  sign: (actor: Pick<NewActor, 'id' | 'role'>) => string,
  random = Math.random,
) {
  const batch = randomUUID();
  const identity = () => ({ id: randomUUID(), eval_batch_id: batch });
  const placement = () => ({
    origin: input.near,
    meters: 1_000 * Math.sqrt(random()),
    bearingRadians: 2 * Math.PI * random(),
  });
  const riders = Array.from({ length: input.riders }, () => ({
    ...identity(),
    role: 'RIDER' as const,
    capacity: input.rider_capacity,
  }));
  const restaurants = Array.from({ length: input.restaurants }, () => ({
    ...identity(),
    role: 'RESTAURANT' as const,
    placement: placement(),
  }));
  const customers = Array.from({ length: input.customers }, () => ({
    ...identity(),
    role: 'CUSTOMER' as const,
    placement: placement(),
  }));
  const withToken = (actor: Pick<NewActor, 'id' | 'role'>) => ({
    id: actor.id,
    token: sign(actor),
  });

  return db.transaction().execute(async (tx) => {
    await insertActors(tx, [...riders, ...restaurants, ...customers]);
    return {
      riders: riders.map((rider) => ({
        ...withToken(rider),
        capacity: rider.capacity,
      })),
      restaurants: restaurants.map(withToken),
      customers: customers.map(withToken),
    };
  });
}

export function registerEvaluationRoute(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
) {
  app.post<{ Body: Static<typeof body> }>(
    '/api/eval/actors',
    {
      onRequest: app.limits.guard('provision'),
      bodyLimit: 2048,
      schema: {
        tags: ['Evaluation'],
        summary: 'Provision evaluation actors and issue bearer tokens',
        description:
          'Available when evaluator provisioning is enabled. Counts must sum to 1–1000.',
        body,
        response: {
          200: provisioned,
          400: errorResponse,
          413: errorResponse,
          415: errorResponse,
          429: limited,
          500: errorResponse,
          503: undecided,
        },
      },
    },
    async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const input = request.body;
      const total = input.riders + input.restaurants + input.customers;
      if (total === 0 || total > maxTotal) {
        return sendError(
          reply,
          400,
          'VALIDATION_ERROR',
          'Provision between 1 and 1000 actors.',
        );
      }

      return provisionActors(db, input, (actor) => issueToken(app.jwt, actor));
    },
  );
}
