import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE rider_routes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      rider_id uuid NOT NULL REFERENCES rider_profiles(actor_id),
      order_a uuid NOT NULL REFERENCES orders(id),
      order_b uuid NOT NULL REFERENCES orders(id),
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      state text NOT NULL DEFAULT 'ACTIVE' CHECK (state IN ('ACTIVE','DELIVERED','CANCELLED','SUPERSEDED')),
      stops text[] NOT NULL,
      meters double precision NOT NULL CHECK (meters >= 0 AND meters < 'Infinity'),
      seconds double precision NOT NULL CHECK (seconds >= 0 AND seconds < 'Infinity'),
      decision jsonb NOT NULL CHECK (jsonb_typeof(decision) = 'object'),
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CHECK (order_a <> order_b),
      CHECK (isfinite(created_at) AND isfinite(updated_at) AND updated_at >= created_at),
      CHECK (CASE WHEN state = 'ACTIVE' THEN stops IN (
        ARRAY['PA','PB','DA','DB'], ARRAY['PA','PB','DB','DA'],
        ARRAY['PB','PA','DB','DA'], ARRAY['PB','PA','DA','DB'],
        ARRAY['PB','DA','DB'], ARRAY['PB','DB','DA'],
        ARRAY['PA','DA','DB'], ARRAY['PA','DB','DA'],
        ARRAY['DA','DB'], ARRAY['DB','DA']
      ) ELSE stops = ARRAY[]::text[] AND meters = 0 AND seconds = 0 END)
    );
    CREATE UNIQUE INDEX rider_routes_active ON rider_routes (rider_id) WHERE state = 'ACTIVE';
  `.execute(db);
}
