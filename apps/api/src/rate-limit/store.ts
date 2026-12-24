import { sql, type Generated, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { timing, type Limit } from './policy.ts';

export interface RateLimitTables {
  rate_limits: {
    policy: string;
    subject: Buffer;
    tat: Date;
    tat_hour: Generated<Date>;
  };
}

type Db = Kysely<DatabaseTables>;
const us = (value: number) => sql`${value}::float8 * interval '1 microsecond'`;
const backlog = sql`(extract(epoch FROM r.tat - statement_timestamp()) * 1000000)::float8 AS backlog`;

// The row lock serializes every process. The loser of a race evaluates the
// condition against the winner's committed row, never its own snapshot.
export function consumeQuery(policy: string, subject: Buffer, limit: Limit) {
  const { intervalUs, horizonUs } = timing(limit);
  return sql<{ backlog: number }>`
    INSERT INTO rate_limits AS r (policy, subject, tat)
    VALUES (${policy}, ${subject}, statement_timestamp() + ${us(intervalUs)})
    ON CONFLICT (policy, subject) DO UPDATE
      SET tat = greatest(r.tat, statement_timestamp()) + ${us(intervalUs)}
      WHERE r.tat <= statement_timestamp() + ${us(horizonUs)}
    RETURNING ${backlog}`;
}

export async function consume(
  db: Db,
  policy: string,
  subject: Buffer,
  limit: Limit,
) {
  const [admitted] = (await consumeQuery(policy, subject, limit).execute(db))
    .rows;
  if (admitted) return { allowed: true, backlogUs: admitted.backlog };
  // A new statement sees the row that caused the rejection.
  const [current] = (
    await sql<{ backlog: number }>`
      SELECT ${backlog} FROM rate_limits r
      WHERE policy = ${policy} AND subject = ${subject}`.execute(db)
  ).rows;
  return { allowed: false, backlogUs: current?.backlog ?? 0 };
}

export const cleanupBatch = 1000;

// Once the hour containing the arrival time has ended, that time is in the
// past, which is the same state as no row. The array runs the locking batch
// once and lets the delete address those rows directly. A row refreshed before
// the lock fails the recheck and stays.
export const cleanupQuery = sql`
  DELETE FROM rate_limits WHERE ctid = ANY(ARRAY(
    SELECT ctid FROM rate_limits
    WHERE tat_hour <= statement_timestamp() - interval '1 hour'
    ORDER BY tat_hour LIMIT ${cleanupBatch} FOR UPDATE SKIP LOCKED
  )) AND tat < statement_timestamp()`;

export async function removeExpired(db: Db) {
  return Number((await cleanupQuery.execute(db)).numAffectedRows ?? 0);
}
