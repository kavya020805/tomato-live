import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { geography, type Coordinates } from '../identity/actors.ts';

export interface LocationTables {
  rider_locations: {
    rider_id: string;
    position: string;
    received_at: Date;
    observed_at: Date | null;
  };
}

export const maxDelaySeconds = 10;
export const maxSkewSeconds = 5;

// Use the same database clock for both the admissibility window and receipt.
// The conflict predicate runs against the current row after any lock wait.
export async function recordLocation(
  db: Kysely<DatabaseTables>,
  rider: string,
  point: Coordinates,
  observedAt: Date | null,
) {
  const {
    rows: [result],
  } = await sql<{
    future: boolean;
    received_at: Date | null;
  }>`
    WITH ping AS (
      SELECT statement_timestamp() AS receipt, ${observedAt}::timestamptz AS observed
    ), saved AS (
      INSERT INTO rider_locations AS current (rider_id, position, received_at, observed_at)
      SELECT ${rider}::uuid, ${geography(point)}, receipt, observed
      FROM ping
      WHERE observed IS NULL OR observed BETWEEN
        receipt - make_interval(secs => ${maxDelaySeconds})
        AND receipt + make_interval(secs => ${maxSkewSeconds})
      ON CONFLICT (rider_id) DO UPDATE SET
        position = EXCLUDED.position,
        received_at = GREATEST(current.received_at, EXCLUDED.received_at),
        observed_at = EXCLUDED.observed_at
      WHERE COALESCE(EXCLUDED.observed_at, EXCLUDED.received_at)
          > COALESCE(current.observed_at, current.received_at)
      RETURNING received_at
    )
    SELECT observed IS NOT NULL AND observed > receipt + make_interval(secs => ${maxSkewSeconds}) AS future,
           (SELECT received_at FROM saved) AS received_at
    FROM ping
  `.execute(db);
  if (!result) throw new Error('Missing location write result');
  return result;
}
