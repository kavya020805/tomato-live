import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  // Only the server writes this link. Ordinary actors, including every
  // evaluator batch, keep a null and stay interoperable.
  await sql`
    CREATE TABLE demo_sessions (
      id uuid PRIMARY KEY,
      created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
      expires_at timestamptz NOT NULL,
      closed_at timestamptz CHECK (closed_at >= expires_at),
      CHECK (isfinite(expires_at) AND expires_at >= created_at)
    );
    CREATE INDEX demo_sessions_open ON demo_sessions (expires_at) WHERE closed_at IS NULL;

    ALTER TABLE actors
      ADD COLUMN demo_session_id uuid REFERENCES demo_sessions (id),
      ADD CONSTRAINT demo_actor CHECK (
        demo_session_id IS NULL OR (role <> 'ADMIN' AND eval_batch_id IS NULL)
      );
    CREATE INDEX actors_demo_session ON actors (demo_session_id)
      WHERE demo_session_id IS NOT NULL;
  `.execute(db);
}
