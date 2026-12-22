import { sql, type Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { geography, type Coordinates } from '../identity/actors.ts';
import { locationFreshSeconds } from './service.ts';

export interface NearbySearch {
  pickup: Coordinates;
  radiusMeters: number;
  limit: number;
}

export interface NearbyRider {
  rider_id: string;
  capacity: number;
  distance_meters: number;
  received_at: Date;
}

// Use statement time even inside a longer dispatch transaction. The keyed
// scalar lookup avoids rescanning actors for every point when PostGIS
// underestimates broad searches (see docs/GEOSPATIAL.md).
export const onlineRider = sql<boolean>`
  l.received_at > statement_timestamp() - make_interval(secs => ${locationFreshSeconds})
  AND (SELECT a.active AND a.role = 'RIDER' FROM actors a WHERE a.id = l.rider_id)
`;

export async function isRiderOnline(
  db: Kysely<DatabaseTables>,
  riderId: string,
) {
  const { rows } = await sql<{ online: boolean }>`
    SELECT EXISTS (
      SELECT FROM rider_locations l
      WHERE l.rider_id = ${riderId}::uuid AND ${onlineRider}
    ) AS online
  `.execute(db);
  return rows[0]?.online === true;
}

// Keep the production statement available for EXPLAIN in the isolated benchmark.
export function nearbyQuery({ pickup, radiusMeters, limit }: NearbySearch) {
  if (
    !Number.isFinite(pickup.lat) ||
    Math.abs(pickup.lat) > 90 ||
    !Number.isFinite(pickup.lng) ||
    Math.abs(pickup.lng) > 180 ||
    !Number.isFinite(radiusMeters) ||
    radiusMeters <= 0 ||
    radiusMeters > 50_000 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new RangeError('Invalid nearby rider search');

  const origin = geography(pickup);
  return sql<NearbyRider>`
    SELECT l.rider_id, l.received_at,
           (SELECT p.capacity FROM rider_profiles p WHERE p.actor_id = l.rider_id) AS capacity,
           ST_Distance(l.position, ${origin}, true) AS distance_meters
    FROM rider_locations l
    WHERE ST_DWithin(l.position, ${origin}, ${radiusMeters}, true)
      AND ${onlineRider}
    ORDER BY distance_meters, l.rider_id
    LIMIT ${limit}
  `;
}

// Discovery only. Dispatch applies capacity and rotation before LIMIT,
// then rechecks the selected rider under locks in dispatch/reserve.ts.
export async function findNearbyRiders(
  db: Kysely<DatabaseTables>,
  search: NearbySearch,
) {
  return (await nearbyQuery(search).execute(db)).rows;
}
