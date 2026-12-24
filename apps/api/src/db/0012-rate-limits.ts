import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  // Admission state is disposable. UNLOGGED avoids a WAL flush per request and
  // survives clean restarts. PostgreSQL empties the table after a crash.
  // The hour changes rarely, so most updates touch no index and stay HOT.
  await sql`
    CREATE UNLOGGED TABLE rate_limits (
      policy text NOT NULL CHECK (policy ~ '^[a-z_]{1,32}$'),
      subject bytea NOT NULL CHECK (octet_length(subject) = 16),
      tat timestamptz NOT NULL CHECK (isfinite(tat)),
      tat_hour timestamptz NOT NULL GENERATED ALWAYS AS
        (date_bin('1 hour', tat, TIMESTAMPTZ '2000-01-01 00:00:00+00')) STORED,
      PRIMARY KEY (policy, subject)
    ) WITH (fillfactor = 70);
    CREATE INDEX rate_limits_expiry ON rate_limits (tat_hour);
  `.execute(db);
}
