import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import {
  aiEnv,
  call,
  planning,
  selection,
} from '../../test/support/provider.ts';
import { assertTarget } from './safety.ts';
import type { Stack } from './stack.ts';
import type { OrderRecord, Stage, World } from './world.ts';

/** Chooses a tool from the question. Runs in this process, with no network. */
export function fixtureProvider(state: { available: boolean }): typeof fetch {
  return async (_, init) => {
    if (!state.available) return new Response('unavailable', { status: 503 });
    const body = JSON.parse(String(init?.body)) as {
      tools?: unknown;
      messages: { content: string | null }[];
    };
    const question = String(body.messages[1]?.content);
    const [tool, plan] = /rider/.test(question)
      ? [
          'get_dispatch_history',
          { intent: 'ORDER_STATUS', claims: ['DISPATCH'] },
        ]
      : /delay|why/.test(question)
        ? [
            'classify_delay_reason',
            { intent: 'DELAY_REASON', claims: ['DELAY'] },
          ]
        : [
            'get_order_status',
            { intent: 'WHERE_IS_ORDER', claims: ['STATUS'] },
          ];
    return Response.json(
      body.tools ? selection([call(tool as string)]) : planning(plan),
    );
  };
}

const questions: Partial<Record<Stage, string[]>> = {
  paid: ['Has my payment been confirmed?'],
  ready: ['Why is my order delayed?'],
  assigned: [
    'Has a rider been assigned?',
    'What is the estimated delivery time?',
  ],
  pickedUp: ['Where is my order?'],
};
const progress = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
];
const known = ({ at }: OrderRecord) =>
  at.cancelled !== undefined
    ? 5
    : at.delivered !== undefined
      ? 4
      : at.pickedUp !== undefined
        ? 3
        : at.ready !== undefined
          ? 2
          : at.accepted !== undefined
            ? 1
            : 0;

interface Answer {
  order_id: string;
  status: string;
  intent: string;
  mode: 'AI_ASSISTED' | 'DETERMINISTIC';
  answer: string;
  eta: { stage: string };
  tools_used: string[];
}
type Sample = {
  question: string;
  server: 'image' | 'fixture';
  mode: string;
  intent: string;
  answer: string;
};

/**
 * Half the sampled customers ask the production image, which has no provider
 * and answers from local rules. The other half ask the same application code in
 * this process, where the provider is a fixture.
 */
export async function startSupport(world: World, stack: Stack) {
  const { client, metrics, scenario } = world;
  const provider = { available: true };
  const { url: databaseUrl, environment } = {
    url: await stack.databaseUrl(),
    environment: stack.environment(),
  };
  const app = createApp(
    loadConfig({
      ...environment,
      ...aiEnv,
      DATABASE_URL: databaseUrl,
      JWT_SECRET: stack.secrets.JWT_SECRET,
      PAYMENT_WEBHOOK_SECRET: stack.secrets.PAYMENT_WEBHOOK_SECRET,
      LOG_LEVEL: 'silent',
    }),
    { inference: { send: fixtureProvider(provider), observe: () => {} } },
  );
  const fixture = assertTarget(
    await app.listen({ host: '127.0.0.1', port: 0 }),
  );

  // Two to twelve orders that will be delivered, spread over arrival order.
  const eligible = scenario.orders.filter((order) => !order.cancel);
  const count = Math.max(2, Math.min(12, Math.floor(eligible.length / 10)));
  const step = Math.max(1, Math.floor(eligible.length / count));
  const sampled = new Map(
    eligible
      .filter((_, i) => i % step === 0)
      .slice(0, count)
      .map((order, i) => [order.alias, i % 2 ? 'fixture' : 'image'] as const),
  );
  const samples: Sample[] = [];
  const failures: string[] = [];
  const active = new Set<Promise<void>>();

  const request = (
    server: 'image' | 'fixture',
    order_id: string,
    question: string,
    options: { token?: string; expected?: string[]; intentional?: boolean },
  ) =>
    client.post<Answer>(
      'support.ask',
      server === 'fixture'
        ? new URL('/api/support/ask', fixture).href
        : '/api/support/ask',
      { ...options, json: { order_id, question } },
    );
  async function ask(
    record: OrderRecord,
    server: 'image' | 'fixture',
    question: string,
  ) {
    const before = known(record);
    const { body } = await request(server, record.id, question, {
      token: record.customer.token,
    });
    metrics.count('support.' + body.mode);
    if (body.eta.stage) metrics.count('support.eta_present');
    // Grounded answers may never lag behind what the API already confirmed.
    if (body.order_id !== record.id || progress.indexOf(body.status) < before)
      failures.push('support answer contradicts confirmed order state');
    if (server === 'image' && body.mode !== 'DETERMINISTIC')
      failures.push('the offline image reported an AI answer');
    if (samples.length < 20)
      samples.push({
        question,
        server,
        mode: body.mode,
        intent: body.intent,
        answer: body.answer,
      });
    return body;
  }

  return {
    samples,
    failures,
    consult(record: OrderRecord, stage: Stage) {
      const server = sampled.get(record.spec.alias);
      if (!server) return;
      for (const question of questions[stage] ?? []) {
        const task = ask(record, server, question).then(
          () => {},
          (error: unknown) => {
            if (!world.clock.signal.aborted)
              failures.push(
                error instanceof Error ? error.message : 'support failed',
              );
          },
        );
        active.add(task);
        void task.finally(() => active.delete(task));
      }
    },
    /** Access, fallback and allowance checks, after the delivery workload. */
    async probe() {
      await Promise.all(active);
      const records = [...world.orders.values()];
      const mine = records[0]!;
      const other = records.find((r) => r.customer.id !== mine.customer.id);
      const question = 'Where is my order?';
      const expect = async (
        name: string,
        code: string,
        id: string,
        token?: string,
      ) => {
        const reply = await request('image', id, question, {
          ...(token ? { token } : {}),
          expected: [code],
          intentional: true,
        });
        if (reply.code !== code) failures.push(name + ' was not refused');
        else metrics.count('support.' + name);
      };
      await expect('unauthenticated', 'UNAUTHENTICATED', mine.id);
      if (other)
        await expect(
          'foreign_order',
          'NOT_FOUND',
          other.id,
          mine.customer.token,
        );
      provider.available = false;
      const fallback = await ask(mine, 'fixture', question);
      if (fallback.mode !== 'DETERMINISTIC')
        failures.push('provider failure did not fall back to local rules');
      else metrics.count('support.fallback');
      if (!world.config.features.rateLimits) return;
      // One deliberate burst. Every rejection here is expected.
      const target = records.at(-1)!;
      let rejected = 0;
      for (let i = 0; i < 14; i++) {
        const reply = await request('image', target.id, question, {
          token: target.customer.token,
          expected: ['RATE_LIMIT_EXCEEDED'],
          intentional: true,
        });
        if (reply.outcome === 'ok') continue;
        rejected++;
        if (reply.retryAfter < 1) failures.push('429 without Retry-After');
        world.timeline.add(reply.finishedAt, 'rate_limited', 'api', {
          customer: scenario.customers[target.spec.customer]!.alias,
          detail: { operation: 'support.ask', intentional: true },
        });
      }
      metrics.count('support.limited', rejected);
      if (!rejected) failures.push('the support allowance was not enforced');
    },
    async close() {
      await Promise.allSettled(active);
      await app.close();
    },
  };
}
