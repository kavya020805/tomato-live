import { sql, type Kysely, type Transaction } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';

export interface Coordinates {
  lat: number;
  lng: number;
}

export function geography({ lng, lat }: Coordinates) {
  return sql<string>`ST_SetSRID(ST_MakePoint(${lng}, ${lat}), 4326)::geography`;
}

interface Placement {
  origin: Coordinates;
  meters: number;
  bearingRadians: number;
}

export type NewActor = {
  id: string;
  eval_batch_id: string | null;
  demo_session_id?: string;
} & (
  | { role: 'RIDER'; capacity: number }
  | { role: 'RESTAURANT' | 'CUSTOMER'; placement: Placement }
  | { role: 'ADMIN' }
);

export const actorColumns = ['id', 'role', 'active', 'created_at'] as const;

export function findActor(db: Kysely<DatabaseTables>, id: string) {
  return db
    .selectFrom('actors')
    .select(actorColumns)
    .where('id', '=', id)
    .executeTakeFirst();
}

function project({ origin, meters, bearingRadians }: Placement) {
  // PostGIS also overloads ST_Project with a geography as its second argument.
  return sql<string>`ST_Project(${geography(origin)}, ${meters}::float8, ${bearingRadians}::float8)`;
}

// Callers supply a transaction so a profile failure cannot leave a usable actor.
export async function insertActors(
  tx: Transaction<DatabaseTables>,
  actors: NewActor[],
) {
  await tx
    .insertInto('actors')
    .values(
      actors.map(({ id, role, eval_batch_id, demo_session_id }) => ({
        id,
        role,
        eval_batch_id,
        ...(demo_session_id ? { demo_session_id } : {}),
      })),
    )
    .execute();

  const riders = actors.flatMap((actor) =>
    actor.role === 'RIDER'
      ? [{ actor_id: actor.id, capacity: actor.capacity }]
      : [],
  );
  const restaurants = actors.flatMap((actor) =>
    actor.role === 'RESTAURANT'
      ? [{ actor_id: actor.id, pickup_location: project(actor.placement) }]
      : [],
  );
  const customers = actors.flatMap((actor) =>
    actor.role === 'CUSTOMER'
      ? [
          {
            actor_id: actor.id,
            default_delivery_location: project(actor.placement),
          },
        ]
      : [],
  );

  if (riders.length)
    await tx.insertInto('rider_profiles').values(riders).execute();
  if (restaurants.length) {
    await tx.insertInto('restaurant_profiles').values(restaurants).execute();
  }
  if (customers.length) {
    await tx.insertInto('customer_profiles').values(customers).execute();
  }
}
