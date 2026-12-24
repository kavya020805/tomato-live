import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { authenticate, requireRoles, unauthorized } from '../identity/auth.ts';
import { errorResponse, sendError } from '../http-errors.ts';
import { etaSchema } from '../eta/schema.ts';
import { etaStages } from '../eta/estimate.ts';
import { orderStatuses } from '../orders/model.ts';
import { supportQuery, windowSize, terminal } from '../tracking/state.ts';
import { limited, undecided } from '../rate-limit/schema.ts';
import type { createInference } from './inference.ts';
import { evidence } from './evidence.ts';
import { classify, codes } from './delay.ts';
import { answer, intents } from './answer.ts';
import { bindTools, definitions } from './tools.ts';

const closed = { additionalProperties: false };
const uuid = Type.String({ format: 'uuid', minLength: 36, maxLength: 36 });
const body = Type.Object(
  {
    order_id: uuid,
    question: Type.String({
      minLength: 1,
      maxLength: 500,
      pattern: '\\S',
      examples: ['Where is my order?'],
    }),
  },
  closed,
);
const choices = (values: readonly string[]) =>
  Type.Union(values.map((v) => Type.Literal(v)));
const common = { tags: ['Support'], security: [{ bearerAuth: [] }] };
const errors = {
  400: errorResponse,
  401: errorResponse,
  403: errorResponse,
  429: limited,
  500: errorResponse,
};
const identity = { order_id: uuid, status: choices(orderStatuses) };
const delay = {
  code: choices(codes),
  is_delayed: Type.Union([Type.Boolean(), Type.Null()]),
};
const response = Type.Object({
  ...identity,
  answer: Type.String(),
  intent: choices(intents),
  eta: etaSchema,
  delay: Type.Object(delay),
  mode: Type.Union(
    [Type.Literal('DETERMINISTIC'), Type.Literal('AI_ASSISTED')],
    { examples: ['AI_ASSISTED', 'DETERMINISTIC'] },
  ),
  tools_used: Type.Array(choices(definitions.map((t) => t.name))),
  as_of: Type.String({ format: 'date-time' }),
});
const filters = Type.Object(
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
  ...identity,
  ...delay,
  stage: choices(etaStages),
  observed_seconds: duration,
  threshold_seconds: duration,
  quality: Type.String(),
  action: Type.String(),
  eta_available: Type.Boolean(),
});
const page = Type.Object({
  items: Type.Array(operation),
  page_counts: Type.Array(
    Type.Object({ code: choices(codes), count: Type.Integer() }),
  ),
  next_after: Type.Union([uuid, Type.Null()]),
  as_of: Type.Union([Type.String(), Type.Null()]),
});

export function registerSupport(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
  inference: ReturnType<typeof createInference>,
) {
  const auth = authenticate(db);
  // Fastify's normal string decoding replaces malformed UTF-8 before validation.
  const parse = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (request, raw, done) => {
      let text: string;
      try {
        text =
          typeof raw === 'string'
            ? raw
            : new TextDecoder('utf-8', { fatal: true }).decode(raw);
      } catch {
        return done(
          Object.assign(new Error('Invalid UTF-8'), { statusCode: 400 }),
        );
      }
      parse(request, text, done);
    },
  );
  app.post<{ Body: Static<typeof body> }>(
    '/api/support/ask',
    {
      onRequest: [auth, app.limits.guard('support'), requireRoles('CUSTOMER')],
      bodyLimit: 4096,
      schema: {
        ...common,
        summary: 'Ask about your order using verified evidence',
        body,
        querystring: Type.Object({}, closed),
        response: {
          ...errors,
          404: errorResponse,
          413: errorResponse,
          415: errorResponse,
          503: undecided,
          200: response,
        },
      },
    },
    async (req, reply) => {
      const { order_id, question } = req.body;
      if (!question.isWellFormed() || !question.trim())
        return sendError(reply, 400, 'VALIDATION_ERROR', 'Invalid question.');
      const query = supportQuery({
        orderId: order_id,
        actorId: req.principal!.id,
      });
      const read = async () => {
        const {
          rows: [row],
        } = await query.execute(db);
        if (!row?.active || Date.now() >= req.tokenExpiresAt) {
          unauthorized(reply);
          return;
        }
        if (!row.state) {
          sendError(reply, 404, 'NOT_FOUND', 'Order not found.');
          return;
        }
        return evidence(row);
      };
      const initial = await read();
      if (!initial) return reply;
      const result = await inference.infer(question, initial);
      // Claims are categories only. Rebind all values, even on provider failure.
      const latest = result?.refresh ? await read() : initial;
      if (!latest) return reply;
      const tools = bindTools(latest);
      const response = answer(question, tools, result?.plan);
      response.tools_used = [
        ...new Set([...(result?.selected ?? []), ...response.tools_used]),
      ];
      return response;
    },
  );
  app.get<{ Querystring: Static<typeof filters> }>(
    '/api/admin/delays',
    {
      onRequest: [auth, app.limits.guard('admin'), requireRoles('ADMIN')],
      schema: {
        ...common,
        summary: 'Review delay evidence in bounded UUID windows',
        querystring: filters,
        response: { ...errors, 200: page },
      },
    },
    async (req) => {
      const q = req.query;
      const { rows } = await supportQuery(
        q.after ? { after: q.after } : {},
      ).execute(db);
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
    },
  );
}
