import { sql, type Generated, type Kysely } from 'kysely';
import type { AppConfig } from '../config.ts';
import type { DatabaseTables } from '../db/database.ts';
import { createSubject } from '../rate-limit/subject.ts';

export interface BudgetTables {
  ai_reservations: {
    id: Generated<string>;
    reserved_at: Generated<Date>;
    requests: number;
    demo_session: Buffer | null;
    demo_address: Buffer | null;
  };
}

/** One tool selection and one plan. Nothing is ever retried. */
export const requestsPerQuestion = 2;

export type DemoCaller = { session: string; address: string };
export type Exhausted =
  'provider' | 'demo_day' | 'demo_address' | 'demo_session';
/** Null admits the question. A rejected promise admits nothing. */
export type Reserve = (demo?: DemoCaller) => Promise<Exhausted | null>;

type Limits = Extract<AppConfig['supportAI'], { state: 'enabled' }>;
type Used = Record<Exhausted, number>;

export function exhausted(
  used: Used,
  {
    dailyRequests,
    reservedRequests,
    demo,
  }: Pick<Limits, 'dailyRequests' | 'reservedRequests' | 'demo'>,
  isDemo: boolean,
): Exhausted | null {
  const after = used.provider + requestsPerQuestion;
  if (!isDemo) return after > dailyRequests ? 'provider' : null;
  if (!demo || used.demo_session >= demo.perSession) return 'demo_session';
  if (used.demo_address >= demo.perAddressHour) return 'demo_address';
  if (used.demo_day >= demo.perDay) return 'demo_day';
  // The rest of the day's requests stays available to ordinary customers.
  return after > dailyRequests - reservedRequests ? 'provider' : null;
}

/**
 * Charges a question before its first provider request. The full cost is taken
 * and never given back, so a crash or a failed call can only undercount what is
 * left. The connection returns to the pool before inference starts.
 */
export function createBudget(
  db: Kysely<DatabaseTables>,
  config: Pick<AppConfig, 'supportAI' | 'jwtSecret'>,
): Reserve {
  const limits = config.supportAI;
  const subject = createSubject(config.jwtSecret);
  return async (demo) => {
    if (limits.state !== 'enabled') return 'provider';
    const session = demo ? subject('demo', demo.session) : null;
    const address = demo ? subject('ip', demo.address) : null;
    return db
      .transaction()
      .setIsolationLevel('read committed')
      .execute(async (tx) => {
        // Serialize the count with the insert across every API process.
        await sql`SELECT pg_advisory_xact_lock(765502453)`.execute(tx);
        // Demonstration tokens live for at most one hour, so two hours always
        // hold a whole session, also across midnight.
        const {
          rows: [used],
        } = await sql<Used>`
          SELECT
            coalesce(sum(requests) FILTER (WHERE today), 0)::int AS provider,
            count(*) FILTER (WHERE today AND demo_session IS NOT NULL)::int AS demo_day,
            count(*) FILTER (WHERE demo_address = ${address}::bytea
              AND reserved_at > statement_timestamp() - interval '1 hour')::int AS demo_address,
            count(*) FILTER (WHERE demo_session = ${session}::bytea)::int AS demo_session
          FROM (SELECT *, reserved_at >= date_trunc('day', statement_timestamp(), 'UTC') AS today
            FROM ai_reservations
            WHERE reserved_at >= least(date_trunc('day', statement_timestamp(), 'UTC'),
              statement_timestamp() - interval '2 hours')) recent`.execute(tx);
        const limit = exhausted(used!, limits, !!demo);
        if (limit) return limit;
        await tx
          .insertInto('ai_reservations')
          .values({
            requests: requestsPerQuestion,
            demo_session: session,
            demo_address: address,
          })
          .execute();
        await sql`DELETE FROM ai_reservations
          WHERE reserved_at < statement_timestamp() - interval '2 days'`.execute(
          tx,
        );
        return null;
      });
  };
}
