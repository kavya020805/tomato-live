import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    ALTER TABLE rider_locations
      ADD COLUMN movement_at timestamptz CHECK (isfinite(movement_at)),
      ADD COLUMN speed_mps double precision CHECK (speed_mps BETWEEN 2.5 AND 10),
      ADD COLUMN speed_samples smallint NOT NULL DEFAULT 0,
      ADD CONSTRAINT rider_speed_evidence CHECK (
        (speed_samples = 0 AND speed_mps IS NULL)
        OR (speed_samples BETWEEN 1 AND 2 AND speed_mps IS NOT NULL AND movement_at IS NOT NULL)
      );

    CREATE TRIGGER track_rider_assignment_started AFTER INSERT ON dispatch_offers
      FOR EACH ROW WHEN (NEW.state = 'ACCEPTED') EXECUTE FUNCTION wake_order_tracking('rider');
    CREATE TRIGGER track_rider_assignment_changed AFTER UPDATE OF state ON dispatch_offers
      FOR EACH ROW WHEN (
        OLD.state IS DISTINCT FROM NEW.state AND (OLD.state = 'ACCEPTED' OR NEW.state = 'ACCEPTED')
      ) EXECUTE FUNCTION wake_order_tracking('rider');
    CREATE TRIGGER track_rider_assignment_removed AFTER DELETE ON dispatch_offers
      FOR EACH ROW WHEN (OLD.state = 'ACCEPTED') EXECUTE FUNCTION wake_order_tracking('rider');
  `.execute(db);
}
