import { randomUUID } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql, type Kysely } from 'kysely';
import { ConfigError } from '../config.ts';
import type { DatabaseTables } from '../db/database.ts';
import { insertActors } from './actors.ts';

const login = Type.String({ pattern: '^[a-z0-9][a-z0-9._@+-]{0,127}$' });
/** Exactly what hashPassword writes, so a plain password can never be stored. */
const password_hash = Type.String({
  pattern:
    '^\\$argon2id\\$v=19\\$m=19456,t=2,p=1\\$[A-Za-z0-9+/]{22}\\$[A-Za-z0-9+/]{43}$',
});
const closed = { additionalProperties: false };
export const operatorRequest = Type.Union([
  Type.Object({ action: Type.Literal('create'), login, password_hash }, closed),
  Type.Object({ action: Type.Literal('rotate'), login, password_hash }, closed),
  Type.Object({ action: Type.Literal('disable'), login }, closed),
]);

export function readOperatorRequest(text: string) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = undefined;
  }
  // The message never repeats the input, which could hold a password.
  if (!Value.Check(operatorRequest, value))
    throw new ConfigError(
      'Send one JSON object with action, login and, except to disable, an Argon2id password_hash.',
    );
  return value;
}

/**
 * Manages the one private administrator. Only a command on the server reaches
 * this. No route creates, changes or lists administrators.
 */
export function changeOperator(
  db: Kysely<DatabaseTables>,
  request: Static<typeof operatorRequest>,
) {
  return db.transaction().execute(async (tx) => {
    await sql`SELECT pg_advisory_xact_lock(765502451)`.execute(tx);
    const administrators = await tx
      .selectFrom('auth_credentials as credentials')
      .innerJoin('actors', 'actors.id', 'credentials.actor_id')
      .select(['actors.id', 'actors.role', 'actors.active', 'login_identifier'])
      .where((eb) =>
        eb.or([
          eb('login_identifier', '=', request.login),
          eb.and([
            eb('actors.role', '=', 'ADMIN'),
            eb('actors.active', '=', true),
          ]),
        ]),
      )
      .execute();
    const named = administrators.find(
      (account) => account.login_identifier === request.login,
    );
    if (request.action === 'create') {
      if (named) throw new ConfigError('This login already exists.');
      if (administrators.length)
        throw new ConfigError('Another administrator is already active.');
      const id = randomUUID();
      await insertActors(tx, [{ id, role: 'ADMIN', eval_batch_id: null }]);
      await tx
        .insertInto('auth_credentials')
        .values({
          actor_id: id,
          login_identifier: request.login,
          password_hash: request.password_hash,
        })
        .execute();
      return 'created';
    }
    if (named?.role !== 'ADMIN' || !named.active)
      throw new ConfigError('No active administrator has this login.');
    if (request.action === 'rotate') {
      await tx
        .updateTable('auth_credentials')
        .set({ password_hash: request.password_hash })
        .where('actor_id', '=', named.id)
        .execute();
      return 'rotated';
    }
    // Tokens of an inactive account stop working with the next request.
    await tx
      .updateTable('actors')
      .set({ active: false })
      .where('id', '=', named.id)
      .execute();
    return 'disabled';
  });
}
