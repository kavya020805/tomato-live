import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE actors (
      id uuid PRIMARY KEY,
      role text NOT NULL CHECK (role IN ('CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN')),
      active boolean NOT NULL DEFAULT true,
      created_at timestamptz NOT NULL DEFAULT now(),
      eval_batch_id uuid CHECK (eval_batch_id IS NULL OR role <> 'ADMIN'),
      CONSTRAINT actors_id_role_key UNIQUE (id, role)
    );

    CREATE TABLE rider_profiles (
      actor_id uuid PRIMARY KEY,
      role text NOT NULL DEFAULT 'RIDER' CHECK (role = 'RIDER'),
      capacity integer NOT NULL CHECK (capacity BETWEEN 1 AND 100),
      FOREIGN KEY (actor_id, role) REFERENCES actors (id, role) ON DELETE CASCADE
    );

    CREATE TABLE restaurant_profiles (
      actor_id uuid PRIMARY KEY,
      role text NOT NULL DEFAULT 'RESTAURANT' CHECK (role = 'RESTAURANT'),
      pickup_location geography(Point, 4326) NOT NULL,
      FOREIGN KEY (actor_id, role) REFERENCES actors (id, role) ON DELETE CASCADE
    );

    CREATE TABLE customer_profiles (
      actor_id uuid PRIMARY KEY,
      role text NOT NULL DEFAULT 'CUSTOMER' CHECK (role = 'CUSTOMER'),
      default_delivery_location geography(Point, 4326),
      FOREIGN KEY (actor_id, role) REFERENCES actors (id, role) ON DELETE CASCADE
    );

    CREATE TABLE auth_credentials (
      actor_id uuid PRIMARY KEY REFERENCES actors (id) ON DELETE CASCADE,
      login_identifier text NOT NULL UNIQUE
        CHECK (login_identifier COLLATE "C" ~ '^[a-z0-9][a-z0-9._@+-]{0,127}$'),
      password_hash text NOT NULL
    );
  `.execute(db);
}
