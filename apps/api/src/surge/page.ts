import { Type, type Static } from '@sinclair/typebox';
import { footprint } from './geometry.ts';
import { levels, policyVersion, type Snapshot } from './policy.ts';

const level = Type.Union(levels.map((l) => Type.Literal(l)));
const id = Type.String({ pattern: '^-?[0-9]{1,4}:-?[0-9]{1,4}:-?[0-9]{1,4}$' });
export const pressureFilters = Type.Object(
  {
    after: Type.Optional(id),
    level: Type.Optional(level),
    limit: Type.Optional(Type.String({ pattern: '^([1-9]|[1-4][0-9]|50)$' })),
  },
  { additionalProperties: false },
);
const count = Type.Integer({ minimum: 0 });
const point = Type.Object({ lat: Type.Number(), lng: Type.Number() });
const zone = Type.Object({
  zone_id: id,
  center: point,
  polygon: Type.Array(point),
  waiting_orders: count,
  due_orders: count,
  online_riders: count,
  effective_available_slots: count,
  pressure_ratio: Type.Number(),
  level,
  no_supply: Type.Boolean(),
  oldest_wait_seconds: count,
  priority_boost_seconds: count,
});
export const pressurePageSchema = Type.Object({
  enabled: Type.Boolean(),
  policy_version: Type.Literal(policyVersion),
  as_of: Type.String({ format: 'date-time' }),
  snapshot_age_seconds: Type.Number(),
  total_waiting_orders: count,
  unique_available_slots: count,
  online_riders: count,
  zones: Type.Array(zone),
  next_after: Type.Union([id, Type.Null()]),
});

export function pressurePage(
  snapshot: Snapshot,
  enabled: boolean,
  { level, after, limit = '20' }: Static<typeof pressureFilters> = {},
): Static<typeof pressurePageSchema> {
  const filtered = snapshot.zones.filter(
    (z) => (!level || z.level === level) && (!after || z.zone_id > after),
  );
  const zones = filtered
    .slice(0, Number(limit))
    .map((z) => ({ ...z, ...footprint(z.zone_id) }));
  return {
    enabled,
    policy_version: policyVersion,
    as_of: snapshot.as_of.toISOString(),
    snapshot_age_seconds: (performance.now() - snapshot.started) / 1000,
    total_waiting_orders: snapshot.total_waiting_orders,
    unique_available_slots: snapshot.unique_available_slots,
    online_riders: snapshot.online_riders,
    zones,
    next_after: filtered.length > zones.length ? zones.at(-1)!.zone_id : null,
  };
}
