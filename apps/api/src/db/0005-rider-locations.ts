import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE rider_locations (
      rider_id uuid PRIMARY KEY REFERENCES rider_profiles(actor_id) ON DELETE CASCADE,
      position geography(Point, 4326) NOT NULL CHECK (NOT ST_IsEmpty(position::geometry)),
      received_at timestamptz NOT NULL CHECK (isfinite(received_at)),
      observed_at timestamptz CHECK (isfinite(observed_at))
    );

    CREATE INDEX rider_locations_position_gist ON rider_locations USING gist (position);
  `.execute(db);
}
