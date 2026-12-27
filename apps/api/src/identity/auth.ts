import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyJWTOptions, JWT } from '@fastify/jwt';
import type { Kysely } from 'kysely';
import type { AppConfig } from '../config.ts';
import type { DatabaseTables } from '../db/database.ts';
import { sendError } from '../http-errors.ts';
import { findActor } from './actors.ts';
import { roles, type Actor, type Role } from './model.ts';

export const issuer = 'tomato-live';
export const audience = 'tomato-live-api';

interface Claims {
  sub: string;
  role: Role;
}

type VerifiedClaims = Claims & { exp: number };

declare module 'fastify' {
  interface FastifyRequest {
    principal: Actor | null;
    tokenExpiresAt: number;
  }
}

export function jwtOptions(config: AppConfig): FastifyJWTOptions {
  return {
    secret: config.jwtSecret,
    sign: {
      algorithm: 'HS256',
      iss: issuer,
      aud: audience,
      expiresIn: `${config.tokenLifetimeSeconds}s`,
    },
    verify: {
      algorithms: ['HS256'],
      allowedIss: issuer,
      allowedAud: audience,
      requiredClaims: ['sub', 'role', 'iat', 'exp', 'iss', 'aud'],
    },
  };
}

export function issueToken(
  jwt: JWT,
  actor: { id: string; role: Role },
  lifetimeSeconds?: number,
) {
  const claims: Claims = { sub: actor.id, role: actor.role };
  return lifetimeSeconds
    ? jwt.sign(claims, { expiresIn: `${lifetimeSeconds}s` })
    : jwt.sign(claims);
}

function validClaims(value: object): value is VerifiedClaims {
  return (
    'sub' in value &&
    typeof value.sub === 'string' &&
    value.sub.length === 36 &&
    /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/.test(value.sub) &&
    'role' in value &&
    roles.some((role) => role === value.role) &&
    'iat' in value &&
    typeof value.iat === 'number' &&
    Number.isSafeInteger(value.iat) &&
    value.iat <= Math.floor(Date.now() / 1000) &&
    'exp' in value &&
    typeof value.exp === 'number' &&
    Number.isSafeInteger(value.exp) &&
    value.exp > value.iat
  );
}

export function unauthorized(reply: FastifyReply) {
  reply.header('www-authenticate', 'Bearer');
  return sendError(
    reply,
    401,
    'UNAUTHENTICATED',
    'A valid bearer token is required.',
  );
}

function forbidden(reply: FastifyReply) {
  return sendError(reply, 403, 'FORBIDDEN', 'Access is forbidden.');
}

export function authenticate(db: Kysely<DatabaseTables>) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header('cache-control', 'no-store');
    let claims: object;
    try {
      claims = await request.jwtVerify<object>();
    } catch {
      return unauthorized(reply);
    }
    if (!claims || !validClaims(claims)) return unauthorized(reply);

    const actor = await findActor(db, claims.sub);
    if (!actor?.active || actor.role !== claims.role)
      return unauthorized(reply);
    request.principal = actor;
    request.tokenExpiresAt = claims.exp * 1000;
  };
}

export function requireRoles(...allowed: Role[]) {
  return async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.principal) return unauthorized(reply);
    if (!allowed.includes(request.principal.role)) return forbidden(reply);
  };
}

export function requireOwner(
  request: FastifyRequest,
  reply: FastifyReply,
  ownerId: string,
  options?: { allowAdmin: boolean },
) {
  const actor = request.principal;
  if (!actor) return unauthorized(reply);
  if (actor.id === ownerId || (options?.allowAdmin && actor.role === 'ADMIN'))
    return;
  return forbidden(reply);
}
