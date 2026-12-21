import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE TABLE orders (
      id uuid PRIMARY KEY,
      customer_id uuid NOT NULL REFERENCES customer_profiles (actor_id),
      restaurant_id uuid NOT NULL REFERENCES restaurant_profiles (actor_id),
      status text NOT NULL DEFAULT 'PLACED'
        CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
      payment_status text NOT NULL DEFAULT 'PENDING'
        CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED')),
      total integer NOT NULL CHECK (total BETWEEN 1 AND 10000000),
      currency text NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
      pickup_location geography(Point, 4326) NOT NULL,
      delivery_location geography(Point, 4326) NOT NULL,
      created_at timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
      updated_at timestamptz(3) NOT NULL DEFAULT statement_timestamp(),
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      refund_required boolean NOT NULL DEFAULT false
        CHECK (NOT refund_required OR status = 'CANCELLED')
    );

    CREATE TABLE order_items (
      order_id uuid NOT NULL REFERENCES orders (id),
      position integer NOT NULL CHECK (position BETWEEN 1 AND 50),
      name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
      quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 100),
      unit_price integer NOT NULL CHECK (unit_price BETWEEN 1 AND 1000000),
      PRIMARY KEY (order_id, position)
    );

    CREATE TABLE order_events (
      order_id uuid NOT NULL REFERENCES orders (id),
      sequence integer NOT NULL CHECK (sequence > 0),
      previous_status text
        CHECK (previous_status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED')),
      status text NOT NULL
        CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
      actor_id uuid NOT NULL REFERENCES actors (id),
      occurred_at timestamptz(3) NOT NULL,
      reason text CHECK (reason IS NULL OR (status = 'CANCELLED' AND char_length(reason) BETWEEN 1 AND 240)),
      CHECK (
        (sequence = 1 AND previous_status IS NULL AND status = 'PLACED')
        OR (sequence > 1 AND previous_status IS NOT NULL AND status <> 'PLACED'
          AND status <> previous_status)
      ),
      PRIMARY KEY (order_id, sequence)
    );

    CREATE TABLE order_creation_keys (
      customer_id uuid NOT NULL REFERENCES actors (id),
      idempotency_key text COLLATE "C" NOT NULL
        CHECK (idempotency_key ~ '^[A-Za-z0-9._~-]{1,128}$'),
      request_digest bytea NOT NULL CHECK (octet_length(request_digest) = 32),
      order_id uuid NOT NULL UNIQUE REFERENCES orders (id) DEFERRABLE INITIALLY DEFERRED,
      PRIMARY KEY (customer_id, idempotency_key)
    );

    CREATE TABLE dispatch_requests (
      order_id uuid PRIMARY KEY,
      ready_sequence integer NOT NULL,
      created_at timestamptz(3) NOT NULL,
      invalidated_at timestamptz(3),
      FOREIGN KEY (order_id, ready_sequence) REFERENCES order_events (order_id, sequence)
    );
    CREATE INDEX dispatch_requests_pending_idx ON dispatch_requests (created_at, order_id)
      WHERE invalidated_at IS NULL;
  `.execute(db);
}
