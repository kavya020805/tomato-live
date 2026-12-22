import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE FUNCTION wake_order_tracking() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      kind text := TG_ARGV[0];
      subject uuid;
    BEGIN
      IF kind = 'rider' THEN
        subject := CASE WHEN TG_OP = 'DELETE' THEN OLD.rider_id ELSE NEW.rider_id END;
      ELSIF TG_TABLE_NAME = 'dispatch_offers' THEN
        subject := CASE WHEN TG_OP = 'DELETE' THEN OLD.order_id ELSE NEW.order_id END;
      ELSE
        subject := NEW.id;
      END IF;
      PERFORM pg_notify('tomato_tracking', kind || ':' || subject::text);
      RETURN NULL;
    END;
    $$;

    CREATE TRIGGER track_order AFTER INSERT OR UPDATE OF status, payment_status, customer_id ON orders
      FOR EACH ROW EXECUTE FUNCTION wake_order_tracking('order');
    CREATE TRIGGER track_assignment_started AFTER INSERT ON dispatch_offers
      FOR EACH ROW WHEN (NEW.state = 'ACCEPTED') EXECUTE FUNCTION wake_order_tracking('order');
    CREATE TRIGGER track_assignment_changed AFTER UPDATE OF state, rider_id ON dispatch_offers
      FOR EACH ROW WHEN (OLD.state = 'ACCEPTED' OR NEW.state = 'ACCEPTED')
      EXECUTE FUNCTION wake_order_tracking('order');
    CREATE TRIGGER track_assignment_removed AFTER DELETE ON dispatch_offers
      FOR EACH ROW WHEN (OLD.state = 'ACCEPTED') EXECUTE FUNCTION wake_order_tracking('order');
    CREATE TRIGGER track_rider_location AFTER INSERT OR UPDATE OR DELETE ON rider_locations
      FOR EACH ROW EXECUTE FUNCTION wake_order_tracking('rider');
    CREATE TRIGGER track_account AFTER UPDATE OF active, role ON actors
      FOR EACH ROW WHEN (OLD.active IS DISTINCT FROM NEW.active OR OLD.role IS DISTINCT FROM NEW.role)
      EXECUTE FUNCTION wake_order_tracking('actor');
  `.execute(db);
}
