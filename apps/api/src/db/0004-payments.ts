import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE payment_events (
      event_id text COLLATE "C" PRIMARY KEY CHECK (char_length(event_id) BETWEEN 1 AND 128),
      order_id uuid NOT NULL UNIQUE REFERENCES orders(id),
      event_type text NOT NULL CHECK (event_type = 'payment.succeeded'),
      amount integer NOT NULL CHECK (amount BETWEEN 1 AND 10000000),
      after_cancellation boolean NOT NULL,
      processed_at timestamptz(3) NOT NULL DEFAULT statement_timestamp()
    )
  `.execute(db);
}
