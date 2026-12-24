import { sql, type Kysely } from 'kysely';

export async function up(db: Kysely<unknown>) {
  await sql`
    CREATE FUNCTION wake_route_tracking() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP <> 'INSERT' AND OLD.state = 'ACTIVE' THEN
        PERFORM pg_notify('tomato_tracking', 'order:' || OLD.order_a::text);
        PERFORM pg_notify('tomato_tracking', 'order:' || OLD.order_b::text);
      END IF;
      IF TG_OP <> 'DELETE' AND NEW.state = 'ACTIVE' THEN
        PERFORM pg_notify('tomato_tracking', 'order:' || NEW.order_a::text);
        PERFORM pg_notify('tomato_tracking', 'order:' || NEW.order_b::text);
      END IF;
      RETURN NULL;
    END;
    $$;
    CREATE TRIGGER track_route AFTER INSERT OR UPDATE OR DELETE ON rider_routes
      FOR EACH ROW EXECUTE FUNCTION wake_route_tracking();
  `.execute(db);
}
