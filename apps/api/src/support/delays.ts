import { Type, type Static } from '@sinclair/typebox';
import type { Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { etaStages } from '../eta/estimate.ts';
import { orderStatuses } from '../orders/model.ts';
import { supportQuery, terminal, windowSize } from '../tracking/state.ts';
import { classify, codes } from './delay.ts';
import { evidence } from './evidence.ts';

const closed = { additionalProperties: false };
const uuid = Type.String({ format: 'uuid', minLength: 36, maxLength: 36 });
const choices = (values: readonly string[]) =>
  Type.Union(values.map((v) => Type.Literal(v)));
export const delayFilters = Type.Object(
  {
    after: Type.Optional(uuid),
    limit: Type.Optional(Type.String({ pattern: '^([1-9]|[1-4][0-9]|50)$' })),
    stage: Type.Optional(choices(etaStages)),
    code: Type.Optional(choices(codes)),
    scope: Type.Optional(choices(['active', 'terminal'])),
  },
  closed,
);
const duration = Type.Union([Type.Integer(), Type.Null()]);
const operation = Type.Object({
  order_id: uuid,
  status: choices(orderStatuses),
  code: choices(codes),
  is_delayed: Type.Union([Type.Boolean(), Type.Null()]),
  stage: choices(etaStages),
  observed_seconds: duration,
  threshold_seconds: duration,
  quality: Type.String(),
  action: Type.String(),
  eta_available: Type.Boolean(),
});
export const delayPageSchema = Type.Object({
  items: Type.Array(operation),
  page_counts: Type.Array(
    Type.Object({ code: choices(codes), count: Type.Integer() }),
  ),
  next_after: Type.Union([uuid, Type.Null()]),
  as_of: Type.Union([Type.String(), Type.Null()]),
});

/** One bounded window. A session narrows it to that demonstration's orders. */
export async function delayPage(
  db: Kysely<DatabaseTables>,
  q: Static<typeof delayFilters>,
  session?: string,
) {
  const { rows } = await supportQuery({
    ...(q.after ? { after: q.after } : {}),
    ...(session ? { session } : {}),
  }).execute(db);
  const items = [];
  let examined = 0;
  for (const row of rows.slice(0, windowSize)) {
    examined++;
    const facts = evidence(row);
    const reason = classify(facts);
    const { status, order_id } = facts.order;
    if (
      (q.code && q.code !== reason.code) ||
      (q.stage && q.stage !== reason.stage) ||
      (q.scope && q.scope !== (terminal(status) ? 'terminal' : 'active'))
    )
      continue;
    items.push({
      order_id,
      status,
      ...reason,
      eta_available: facts.eta.method === 'GEOGRAPHIC_ESTIMATE',
    });
    if (items.length === Number(q.limit ?? 20)) break;
  }
  return {
    items,
    page_counts: Array.from(
      Map.groupBy(items, (item) => item.code),
      ([code, rows]) => ({ code, count: rows.length }),
    ),
    next_after: examined < rows.length ? rows[examined - 1]!.id : null,
    as_of: rows[0]?.state?.server_time ?? null,
  };
}
