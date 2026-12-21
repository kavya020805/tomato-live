import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../src/db/database.ts';
import type { Coordinates } from '../src/identity/actors.ts';
import { nearbyQuery } from '../src/location/search.ts';

interface Node {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Node[];
}
type Plan = {
  Plan: Node;
  'Planning Time': number;
  'Execution Time': number;
  JIT?: { Timing: { Total: number } };
};
function flatten(node: Node): Node[] {
  return [node, ...(node.Plans ?? []).flatMap(flatten)];
}

// Only called with the benchmark's newly created container.
export async function measurePlans(
  db: Kysely<DatabaseTables>,
  pickup: Coordinates,
) {
  for (const size of [100, 1000, 10000]) {
    await sql`TRUNCATE actors CASCADE`.execute(db);
    await sql`
      WITH fleet AS MATERIALIZED (
        SELECT i, gen_random_uuid() AS id,
          CASE WHEN i<=3 THEN 0.002 WHEN i%10<4 THEN 0.012 ELSE 0.22 END AS spread
        FROM generate_series(1,${size}::int) i
      ), accounts AS (
        INSERT INTO actors(id,role,active)
        SELECT id,'RIDER',i%37<>0 FROM fleet RETURNING id
      ), profiles AS (
        INSERT INTO rider_profiles(actor_id,capacity)
        SELECT id,2 FROM accounts RETURNING actor_id
      )
      INSERT INTO rider_locations(rider_id,position,received_at)
      SELECT id, ST_SetSRID(ST_MakePoint(
          ${pickup.lng}::float8 + spread*sin(i*2.399963)*sqrt((i*71%997)/997.0),
          ${pickup.lat}::float8 + spread*cos(i*2.399963)*sqrt((i*71%997)/997.0)
        ),4326)::geography,
        statement_timestamp() - CASE WHEN i%5=0 THEN interval '2 minutes' ELSE interval '5 seconds' END
      FROM fleet JOIN profiles ON actor_id=id WHERE i%19<>0
    `.execute(db);
    await sql`ANALYZE actors; ANALYZE rider_profiles; ANALYZE rider_locations`.execute(
      db,
    );
    for (const extraIndex of size === 10000 ? [false, true] : [false]) {
      if (extraIndex)
        await sql`CREATE INDEX bench_receipt ON rider_locations(received_at)`.execute(
          db,
        );
      for (const radiusMeters of [300, 20000]) {
        const limit = 10;
        const query = nearbyQuery({ pickup, radiusMeters, limit });
        await query.execute(db);
        const { rows } = await sql<{
          'QUERY PLAN': [Plan];
        }>`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`.execute(db);
        const plan = rows[0]!['QUERY PLAN'][0];
        const root = plan.Plan;
        const nodes = flatten(root);
        const lookups = nodes
          .filter((n) =>
            ['actors', 'rider_profiles'].includes(n['Relation Name'] ?? ''),
          )
          .map((n) => [n['Relation Name'], n['Node Type'], n['Actual Loops']]);
        const candidates = nodes.find((n) => n['Node Type'] === 'Sort')
          ?.Plans?.[0]?.['Actual Rows'];
        const scans = nodes
          .filter(
            (n) =>
              n['Relation Name'] === 'rider_locations' ||
              n['Node Type'] === 'Bitmap Index Scan',
          )
          .map((n) => ({
            scan: n['Node Type'],
            index: n['Index Name'],
            rows: n['Actual Rows'],
            loops: n['Actual Loops'],
            removed: n['Rows Removed by Filter'] ?? 0,
          }));
        console.log(
          JSON.stringify({
            size,
            extraIndex,
            radiusMeters,
            limit,
            candidates,
            returned: root['Actual Rows'],
            planMs: plan['Planning Time'],
            execMs: plan['Execution Time'],
            jitMs: plan.JIT?.Timing.Total,
            lookups,
            hits: root['Shared Hit Blocks'],
            reads: root['Shared Read Blocks'],
            scans,
          }),
        );
        if (
          candidates === undefined ||
          root['Actual Rows'] !== Math.min(limit, candidates)
        )
          throw new Error('Unexpected plan cardinality');
      }
    }
  }
  await sql`DROP INDEX bench_receipt`.execute(db);
}
