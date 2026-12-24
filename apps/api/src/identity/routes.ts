import { randomBytes } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { errorResponse, sendError } from '../http-errors.ts';
import { limited, undecided } from '../rate-limit/schema.ts';
import { findActor } from './actors.ts';
import { authenticate, issueToken, requireOwner } from './auth.ts';
import { actorSchema, safeActor, uuidSchema } from './model.ts';
import {
  hashPassword,
  maxPasswordLength,
  normalizeLogin,
  verifyPassword,
} from './passwords.ts';

const loginBody = Type.Object(
  {
    login: Type.String({
      maxLength: 128,
      pattern: '^[ ]*[a-zA-Z0-9][a-zA-Z0-9._@+\\-]*[ ]*$',
      examples: ['demo-customer'],
    }),
    password: Type.String({
      minLength: 1,
      maxLength: maxPasswordLength,
      writeOnly: true,
    }),
  },
  { additionalProperties: false },
);

const actorParams = Type.Object(
  { id: uuidSchema },
  { additionalProperties: false },
);
const bearer = [{ bearerAuth: [] }];
const actor = {
  tags: ['Identity'],
  security: bearer,
  response: {
    200: actorSchema,
    401: errorResponse,
    429: limited,
    500: errorResponse,
  },
};

async function verifyAccount(
  db: Kysely<DatabaseTables>,
  { login, password }: Static<typeof loginBody>,
  dummyHash: string,
) {
  const account = await db
    .selectFrom('auth_credentials as credentials')
    .innerJoin('actors as actor', 'actor.id', 'credentials.actor_id')
    .select(['actor.id', 'credentials.password_hash'])
    .where('credentials.login_identifier', '=', normalizeLogin(login))
    .where('actor.active', '=', true)
    .executeTakeFirst();
  const valid = await verifyPassword(
    account?.password_hash ?? dummyHash,
    password,
  );
  if (!valid || !account) return;
  const actor = await findActor(db, account.id);
  if (actor?.active) return actor;
}

export async function registerIdentityRoutes(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
) {
  const auth = [authenticate(db), app.limits.guard('identity')];
  const dummyHash = await hashPassword(randomBytes(32));
  let inFlightLogins = 0;

  app.post<{ Body: Static<typeof loginBody> }>(
    '/api/auth/login',
    {
      bodyLimit: 2048,
      // The process-local throttle applies only without distributed limits.
      ...(app.limits.enabled
        ? { onRequest: app.limits.guard('login') }
        : { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }),
      schema: {
        tags: ['Identity'],
        summary: 'Obtain an access token for a provisioned account',
        body: loginBody,
        response: {
          200: Type.Object({ access_token: Type.String(), actor: actorSchema }),
          400: errorResponse,
          401: errorResponse,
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
      // Bound total hash work even when requests arrive from many IPs.
      if (inFlightLogins >= 4) {
        return sendError(
          reply.header('retry-after', '1'),
          429,
          'TOO_MANY_REQUESTS',
          'Try again shortly.',
        );
      }
      inFlightLogins++;
      try {
        const account = await verifyAccount(db, request.body, dummyHash);
        if (!account) {
          return sendError(
            reply,
            401,
            'INVALID_CREDENTIALS',
            'Invalid login credentials.',
          );
        }
        return {
          access_token: issueToken(app.jwt, account),
          actor: safeActor(account),
        };
      } finally {
        inFlightLogins--;
      }
    },
  );

  app.get(
    '/api/auth/me',
    {
      onRequest: auth,
      schema: { ...actor, summary: 'Read the authenticated actor' },
    },
    async (request) => {
      if (!request.principal)
        throw new Error('Authentication hook did not set the principal');
      return safeActor(request.principal);
    },
  );

  app.get<{ Params: Static<typeof actorParams> }>(
    '/api/actors/:id',
    {
      onRequest: auth,
      schema: {
        ...actor,
        summary: 'Read an actor as that actor or an admin',
        description:
          'Only the actor identified by the path or an authenticated admin may read this resource.',
        params: actorParams,
        response: {
          ...actor.response,
          400: errorResponse,
          403: errorResponse,
          404: errorResponse,
        },
      },
    },
    async (request, reply) => {
      const id = request.params.id.toLowerCase();
      const denied = requireOwner(request, reply, id, { allowAdmin: true });
      if (denied) return denied;

      const target =
        request.principal?.id === id
          ? request.principal
          : await findActor(db, id);
      if (!target)
        return sendError(reply, 404, 'NOT_FOUND', 'Actor not found.');
      return safeActor(target);
    },
  );
}
