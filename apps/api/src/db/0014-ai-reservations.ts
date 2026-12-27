import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  // One row per admitted hosted question, written before the provider is
  // called. Unlike rate_limits this is logged, so a crash cannot refill it.
  // Demonstrations carry two keyed digests, never an address or a question.
  await sql`
    CREATE TABLE ai_reservations (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      reserved_at timestamptz NOT NULL DEFAULT statement_timestamp(),
      requests smallint NOT NULL CHECK (requests > 0),
      demo_session bytea CHECK (octet_length(demo_session) = 16),
      demo_address bytea CHECK (octet_length(demo_address) = 16),
      CHECK ((demo_session IS NULL) = (demo_address IS NULL))
    );
    CREATE INDEX ai_reservations_time ON ai_reservations (reserved_at);
  `.execute(db);
}
