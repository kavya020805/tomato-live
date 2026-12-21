import { randomUUID } from 'node:crypto';
import { sql, type Kysely } from 'kysely';
import { ConfigError } from '../config.ts';
import { insertActors, type NewActor } from './actors.ts';
import type { DatabaseTables } from '../db/database.ts';
import { roles } from './model.ts';
import { hashPassword, maxPasswordLength } from './passwords.ts';

export async function seedDemoAccounts(
  db: Kysely<DatabaseTables>,
  env: NodeJS.ProcessEnv,
) {
  if (env.NODE_ENV === 'production') {
    throw new ConfigError('Demo seeding is disabled in production mode.');
  }
  const accounts = roles.map((role) => {
    const key = `DEMO_${role}_PASSWORD`;
    const password = env[key];
    if (
      !password ||
      password.length < 16 ||
      password.length > maxPasswordLength ||
      !password.trim()
    ) {
      throw new ConfigError(
        `${key} must contain 16 to ${maxPasswordLength} characters.`,
      );
    }
    return { role, login_identifier: `demo-${role.toLowerCase()}`, password };
  });
  if (
    new Set(accounts.map(({ password }) => password)).size !== accounts.length
  ) {
    throw new ConfigError('Use a different password for each demo account.');
  }

  return db.transaction().execute(async (tx) => {
    // Serialize seed commands against the same database. The login key stays unique
    // even if another writer bypasses the CLI.
    await sql`SELECT pg_advisory_xact_lock(765502451)`.execute(tx);
    const existing = await tx
      .selectFrom('auth_credentials as credentials')
      .innerJoin('actors', 'actors.id', 'credentials.actor_id')
      .select(['credentials.login_identifier', 'actors.role'])
      .where(
        'credentials.login_identifier',
        'in',
        accounts.map(({ login_identifier }) => login_identifier),
      )
      .execute();
    const placement = {
      origin: { lat: 23.0225, lng: 72.5714 },
      meters: 0,
      bearingRadians: 0,
    };
    const actors: NewActor[] = [];
    const credentials: DatabaseTables['auth_credentials'][] = [];

    for (const account of accounts) {
      const prior = existing.find(
        ({ login_identifier }) => login_identifier === account.login_identifier,
      );
      if (prior) {
        if (prior.role !== account.role)
          throw new ConfigError('A demo login belongs to a different role.');
        continue;
      }
      const { role, login_identifier, password } = account;
      const id = randomUUID();
      const actor = { id, eval_batch_id: null };
      if (role === 'RIDER') actors.push({ ...actor, role, capacity: 2 });
      else if (role === 'ADMIN') actors.push({ ...actor, role });
      else actors.push({ ...actor, role, placement });
      credentials.push({
        actor_id: id,
        login_identifier,
        password_hash: await hashPassword(password),
      });
    }

    if (actors.length) {
      await insertActors(tx, actors);
      await tx.insertInto('auth_credentials').values(credentials).execute();
    }
    return actors.length;
  });
}
