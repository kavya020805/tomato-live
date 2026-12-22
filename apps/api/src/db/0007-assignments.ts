import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    ALTER TABLE dispatch_offers
      ADD COLUMN accepted_at timestamptz,
      DROP CONSTRAINT dispatch_offers_state_check,
      DROP CONSTRAINT dispatch_offers_check2,
      DROP CONSTRAINT dispatch_offers_check3,
      ADD CONSTRAINT offer_state CHECK (state IN ('PENDING','ACCEPTED','EXPIRED','CANCELLED','COMPLETED')),
      ADD CONSTRAINT offer_occupancy CHECK ((state IN ('PENDING','ACCEPTED')) = (slot_limit IS NOT NULL)),
      ADD CONSTRAINT offer_resolution CHECK ((slot_limit IS NULL) = (resolved_at IS NOT NULL)),
      ADD CONSTRAINT offer_evidence CHECK (
        state = 'CANCELLED' OR (state IN ('ACCEPTED','COMPLETED')) = (accepted_at IS NOT NULL)
      ),
      ADD CONSTRAINT offer_deadline CHECK (accepted_at >= created_at AND accepted_at < expires_at),
      ADD CONSTRAINT offer_chronology CHECK (isfinite(resolved_at) AND resolved_at >= accepted_at);

    ALTER TABLE dispatch_requests ADD COLUMN assigned_at timestamptz CHECK (isfinite(assigned_at));
    DROP INDEX dispatch_due_idx;
    DROP INDEX dispatch_requests_pending_idx;
    CREATE INDEX dispatch_due_idx ON dispatch_requests (next_attempt_at, created_at, order_id)
      WHERE invalidated_at IS NULL AND assigned_at IS NULL;
  `.execute(db);
}
