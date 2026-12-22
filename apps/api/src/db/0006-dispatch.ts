import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    ALTER TABLE dispatch_requests
      ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT statement_timestamp(),
      ADD COLUMN misses integer NOT NULL DEFAULT 0 CHECK (misses BETWEEN 0 AND 4);
    CREATE INDEX dispatch_due_idx ON dispatch_requests (next_attempt_at, created_at, order_id)
      WHERE invalidated_at IS NULL;

    ALTER TABLE rider_profiles ADD UNIQUE (actor_id, capacity);

    CREATE TABLE dispatch_offers (
      offer_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      order_id uuid NOT NULL REFERENCES dispatch_requests(order_id),
      rider_id uuid NOT NULL REFERENCES rider_profiles(actor_id),
      attempt integer NOT NULL CHECK (attempt > 0),
      slot integer NOT NULL CHECK (slot BETWEEN 1 AND 100),
      slot_limit integer CHECK (slot <= slot_limit),
      created_at timestamptz NOT NULL CHECK (isfinite(created_at)),
      expires_at timestamptz NOT NULL CHECK (expires_at = created_at + interval '30 seconds'),
      state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING','EXPIRED','CANCELLED')),
      resolved_at timestamptz,
      UNIQUE (order_id, attempt),
      FOREIGN KEY (rider_id, slot_limit) REFERENCES rider_profiles(actor_id, capacity)
        ON UPDATE CASCADE,
      CHECK ((state = 'PENDING') = (slot_limit IS NOT NULL)),
      CHECK ((state = 'PENDING') = (resolved_at IS NULL)),
      CHECK (resolved_at >= created_at),
      CHECK (state <> 'EXPIRED' OR resolved_at >= expires_at)
    );
    CREATE UNIQUE INDEX dispatch_live_order ON dispatch_offers (order_id)
      WHERE slot_limit IS NOT NULL;
    CREATE UNIQUE INDEX dispatch_live_slot ON dispatch_offers (rider_id, slot)
      WHERE slot_limit IS NOT NULL;
    CREATE INDEX dispatch_rider_pending ON dispatch_offers (rider_id, created_at, offer_id)
      WHERE state = 'PENDING';
    CREATE INDEX dispatch_rotation ON dispatch_offers (order_id, rider_id, attempt DESC);
  `.execute(db);
}
