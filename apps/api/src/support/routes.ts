import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { DatabaseTables } from '../db/database.ts';
import { authenticate, requireRoles, unauthorized } from '../identity/auth.ts';
import { errorResponse, sendError } from '../http-errors.ts';
import { etaSchema } from '../eta/schema.ts';
import { orderStatuses } from '../orders/model.ts';
import { supportQuery } from '../tracking/state.ts';
import { clientAddress } from '../rate-limit/limiter.ts';
import { limited, undecided } from '../rate-limit/schema.ts';
import type { createInference } from './inference.ts';
import { evidence } from './evidence.ts';
import { codes } from './delay.ts';
import { delayFilters, delayPage, delayPageSchema } from './delays.ts';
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
        return { facts: evidence(row), session: row.demo_session };
      };
      const initial = await read();
      if (!initial) return reply;
      // Demonstrations are public, so they have tighter budgets of their own.
      const { session } = initial;
      const result = await inference.infer(
        question,
        initial.facts,
        session ? { session, address: clientAddress(req) } : undefined,
      );
      // Claims are categories only. Rebind all values, even on provider failure.
      const latest = result?.refresh ? await read() : initial;
      if (!latest) return reply;
      const tools = bindTools(latest.facts);
      const response = answer(question, tools, result?.plan);
      response.tools_used = [
        ...new Set([...(result?.selected ?? []), ...response.tools_used]),
      ];
      return response;
    },
  );
  app.get<{ Querystring: Static<typeof delayFilters> }>(
    '/api/admin/delays',
    {
      onRequest: [auth, app.limits.guard('admin'), requireRoles('ADMIN')],
      schema: {
        ...common,
        summary: 'Review delay evidence in bounded UUID windows',
        querystring: delayFilters,
        response: { ...errors, 200: delayPageSchema },
      },
    },
    async (req) => delayPage(db, req.query),
  );
}
