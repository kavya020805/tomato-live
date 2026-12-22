import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { etaConfig, movementConfig } from '../eta/config.ts';
import { geography, type Coordinates } from '../identity/actors.ts';

export interface LocationTables {
  rider_locations: {
    rider_id: string;
    position: string;
    received_at: Date;
    observed_at: Date | null;
    movement_at: Date | null;
    speed_mps: number | null;
    speed_samples: number;
  };
}

export const maxDelaySeconds = 10;
export const maxSkewSeconds = 5;
export const locationFreshSeconds = 60;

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
      INSERT INTO rider_locations AS current (rider_id, position, received_at, observed_at, movement_at)
      SELECT ${rider}::uuid, ${geography(point)}, receipt, observed, receipt
      FROM ping
      WHERE observed IS NULL OR observed BETWEEN
        receipt - make_interval(secs => ${maxDelaySeconds})
        AND receipt + make_interval(secs => ${maxSkewSeconds})
      ON CONFLICT (rider_id) DO UPDATE SET
        position = EXCLUDED.position,
        received_at = GREATEST(current.received_at, EXCLUDED.received_at),
        observed_at = EXCLUDED.observed_at,
        (movement_at, speed_mps, speed_samples) = (
          WITH timing AS (
            SELECT extract(epoch FROM (EXCLUDED.received_at - current.received_at)) AS receipt_gap,
              extract(epoch FROM (COALESCE(EXCLUDED.observed_at, EXCLUDED.received_at)
                - COALESCE(current.observed_at, current.received_at)))::double precision AS seconds,
              COALESCE(current.movement_at, current.received_at) AS last_movement,
              (EXCLUDED.observed_at IS NULL) <> (current.observed_at IS NULL) AS changed_clock
          ), sample AS (
            SELECT *, changed_clock OR receipt_gap > ${movementConfig.maxGapSeconds}
              OR seconds > ${movementConfig.maxGapSeconds} AS reset,
              CASE WHEN NOT changed_clock AND receipt_gap > 0
                AND receipt_gap <= ${movementConfig.maxGapSeconds}
                AND seconds BETWEEN ${movementConfig.minIntervalSeconds} AND ${movementConfig.maxGapSeconds}
              THEN ST_Distance(current.position, EXCLUDED.position, true) END AS meters
            FROM timing
          ), rate AS (
            SELECT *, meters / NULLIF(seconds, 0) AS mps,
              EXCLUDED.received_at - last_movement >= make_interval(secs => ${movementConfig.stalledAfterSeconds})
                AS aged
            FROM sample
          )
          SELECT CASE WHEN receipt_gap > ${movementConfig.maxGapSeconds} OR (meters >= ${movementConfig.minDisplacementMeters}
                AND mps <= ${movementConfig.maxSampleSpeedMps})
              THEN EXCLUDED.received_at ELSE last_movement END,
            CASE WHEN reset OR mps > ${movementConfig.maxSampleSpeedMps} THEN NULL
              WHEN meters >= ${movementConfig.minDisplacementMeters} THEN
                ${movementConfig.alpha}::double precision * least(${movementConfig.maxEffectiveSpeedMps}::double precision,
                  greatest(${movementConfig.minEffectiveSpeedMps}::double precision, mps))
                + (1 - ${movementConfig.alpha}::double precision) *
                  COALESCE(CASE WHEN NOT aged THEN current.speed_mps END, ${etaConfig.defaultSpeedMps}::double precision)
              ELSE current.speed_mps END,
            CASE WHEN reset OR mps > ${movementConfig.maxSampleSpeedMps} THEN 0
              WHEN meters >= ${movementConfig.minDisplacementMeters} THEN
                least(${movementConfig.requiredSamples}::int, 1 + CASE WHEN aged THEN 0 ELSE current.speed_samples END)
              ELSE current.speed_samples END
          FROM rate
        )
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
