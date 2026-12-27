import { createHmac } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type { Kysely } from 'kysely';
import type { AppConfig } from '../config.ts';
import type { DatabaseTables } from '../db/database.ts';
import { errorResponse, sendError } from '../http-errors.ts';
import { authenticate, issueToken, requireRoles } from '../identity/auth.ts';
import { uuidSchema, type Role } from '../identity/model.ts';
import { limited, undecided } from '../rate-limit/schema.ts';
import { delayPage, delayPageSchema } from '../support/delays.ts';
import { readPressure } from '../surge/evidence.ts';
import { pressurePage, pressurePageSchema } from '../surge/page.ts';
import { fresh } from '../surge/policy.ts';
import { terminal } from '../tracking/state.ts';
import { maxOrdersPerSession, places } from './model.ts';
import {
  createSession,
  endSession,
  openSessionOf,
  payableOrder,
  riderCapacity,
} from './service.ts';

const closed = { additionalProperties: false };
const empty = Type.Object({}, closed);
const point = Type.Object({ lat: Type.Number(), lng: Type.Number() });
const actor = { id: uuidSchema, token: Type.String(), location: point };
const session = Type.Object({
  session_id: uuidSchema,
  expires_at: Type.String({ format: 'date-time' }),
  max_orders: Type.Integer(),
  customer: Type.Object(actor),
  restaurant: Type.Object(actor),
  rider: Type.Object({ ...actor, capacity: Type.Integer() }),
});
const params = Type.Object({ id: uuidSchema }, closed);
const common = { tags: ['Demonstration'], querystring: empty };
const secured = { ...common, security: [{ bearerAuth: [] }] };
const errors = {
  400: errorResponse,
  401: errorResponse,
  403: errorResponse,
  429: limited,
  500: errorResponse,
  503: undecided,
};

/** Configuration only, so a client can present itself without probing. */
export function registerDemoStatus(app: FastifyInstance, config: AppConfig) {
  const { supportAI } = config;
  const hosted =
    config.demo && supportAI.state === 'enabled' ? supportAI.demo : null;
  const status = {
    enabled: !!config.demo,
    session_seconds: config.demo?.seconds ?? null,
    max_orders: maxOrdersPerSession,
    features: {
      batching: !!config.dispatch.batching,
      surge: !!config.dispatch.surge,
      support_ai: !!hosted,
    },
    // How many questions of one demonstration a hosted model may read.
    support_ai_questions: hosted?.perSession ?? 0,
  };
  app.get(
    '/api/demo',
    {
      schema: {
        ...common,
        summary: 'Read which demonstration features this server offers',
        response: {
          200: Type.Object({
            enabled: Type.Boolean(),
            session_seconds: Type.Union([Type.Integer(), Type.Null()]),
            max_orders: Type.Integer(),
            features: Type.Object({
              batching: Type.Boolean(),
              surge: Type.Boolean(),
              support_ai: Type.Boolean(),
            }),
            support_ai_questions: Type.Integer(),
          }),
          400: errorResponse,
        },
      },
    },
    async () => status,
  );
}

export function registerDemo(
  app: FastifyInstance,
  db: Kysely<DatabaseTables>,
  config: AppConfig,
  demo: NonNullable<AppConfig['demo']>,
) {
  const auth = [authenticate(db), app.limits.guard('demo_action')];

  // Sign the stored order and deliver it to the ordinary webhook, so a
  // demonstration payment passes every check a real provider event does.
  async function settle(order: { id: string; total: number }) {
    const payload = JSON.stringify({
      id: `demo_${order.id}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const digest = createHmac('sha256', config.paymentWebhookSecret)
      .update(`${timestamp}.${payload}`)
      .digest('hex');
    const response = await app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: {
        'content-type': 'application/json',
        'x-signature': `t=${timestamp},v1=${digest}`,
      },
      payload,
    });
    if (response.statusCode === 200) return true;
    const { error } = response.json<{ error: { code: string } }>();
    return error.code === 'PAYMENT_EVENT_REPLAYED';
  }

  app.post(
    '/api/demo/sessions',
    {
      bodyLimit: 1024,
      // The process-local throttle applies only without distributed limits.
      ...(app.limits.enabled
        ? { onRequest: app.limits.guard('demo_create') }
        : { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }),
      schema: {
        ...common,
        summary: 'Create one isolated customer, restaurant and rider',
        description:
          'Available when demonstrations are enabled. The actors can only meet each other and stop working when the session ends.',
        response: {
          201: session,
          400: errorResponse,
          413: errorResponse,
          415: errorResponse,
          429: limited,
          500: errorResponse,
          503: undecided,
        },
      },
    },
    async (_request, reply) => {
      reply.header('cache-control', 'no-store');
      const created = await createSession(db, demo.seconds, demo.maxSessions);
      if (!created)
        return sendError(
          reply.header('retry-after', '60'),
          503,
          'DEMO_BUSY',
          'Every demonstration place is in use. Try again shortly.',
        );
      const present = (
        { id, role }: { id: string; role: Role },
        location: { lat: number; lng: number },
      ) => ({
        id,
        token: issueToken(app.jwt, { id, role }, demo.seconds),
        location,
      });
      reply.status(201);
      return {
        session_id: created.id,
        expires_at: created.expires_at.toISOString(),
        max_orders: maxOrdersPerSession,
        customer: present(created.customer, places.customer),
        restaurant: present(created.restaurant, places.restaurant),
        rider: {
          ...present(created.rider, places.rider),
          capacity: riderCapacity,
        },
      };
    },
  );

  app.post<{ Params: Static<typeof params> }>(
    '/api/demo/orders/:id/payment',
    {
      onRequest: [...auth, requireRoles('CUSTOMER')],
      bodyLimit: 1024,
      schema: {
        ...secured,
        summary: 'Make the mock payment for your own demonstration order',
        description:
          'The server reads the amount from the order and signs the provider event itself. Orders outside your open demonstration do not exist here.',
        params,
        response: {
          200: Type.Object({
            order_id: uuidSchema,
            payment_status: Type.Literal('SUCCEEDED'),
          }),
          ...errors,
          404: errorResponse,
          409: errorResponse,
          413: errorResponse,
          415: errorResponse,
        },
      },
    },
    async (request, reply) => {
      const id = request.params.id.toLowerCase();
      const order = await payableOrder(db, id, request.principal!.id);
      if (!order)
        return sendError(reply, 404, 'ORDER_NOT_FOUND', 'Order not found.');
      const paid = { order_id: order.id, payment_status: 'SUCCEEDED' as const };
      if (order.payment_status === 'SUCCEEDED') return paid;
      if (terminal(order.status))
        return sendError(
          reply,
          409,
          'INVALID_ORDER_TRANSITION',
          'A finished order cannot be paid.',
        );
      if (await settle(order)) return paid;
      return sendError(
        reply,
        409,
        'DEMO_PAYMENT_REJECTED',
        'The mock payment was not accepted. Read the order and try again.',
      );
    },
  );

  app.post(
    '/api/demo/end',
    {
      onRequest: [...auth, requireRoles('CUSTOMER', 'RESTAURANT', 'RIDER')],
      bodyLimit: 1024,
      schema: {
        ...secured,
        summary: 'End your demonstration and release its rider',
        response: {
          200: Type.Object({ ended: Type.Literal(true) }),
          ...errors,
          413: errorResponse,
          415: errorResponse,
        },
      },
    },
    async (request, reply) => {
      const own = await openSessionOf(db, request.principal!.id);
      if (!own)
        return sendError(reply, 403, 'FORBIDDEN', 'Access is forbidden.');
      await endSession(db, own);
      return { ended: true as const };
    },
  );

  app.get(
    '/api/demo/operations',
    {
      onRequest: [...auth, requireRoles('CUSTOMER', 'RESTAURANT', 'RIDER')],
      schema: {
        ...secured,
        summary: 'Review pressure and delays inside your own demonstration',
        response: {
          200: Type.Object({
            pressure: pressurePageSchema,
            delays: delayPageSchema,
          }),
          ...errors,
        },
      },
    },
    async (request, reply) => {
      const own = await openSessionOf(db, request.principal!.id);
      if (!own)
        return sendError(reply, 403, 'FORBIDDEN', 'Access is forbidden.');
      const snapshot = await readPressure(db, own).catch(() => undefined);
      if (!snapshot || !fresh(snapshot))
        return sendError(
          reply,
          503,
          'SURGE_UNAVAILABLE',
          'Pressure evidence is unavailable.',
        );
      return {
        pressure: pressurePage(snapshot, !!config.dispatch.surge),
        delays: await delayPage(db, {}, own),
      };
    },
  );
}
