import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import { sql } from 'kysely';
import { createApp } from '../src/app.ts';
import { loadConfig, supportConfig } from '../src/config.ts';
import { createDatabase } from '../src/db/database.ts';
import { migrateToLatest } from '../src/db/migrations.ts';
import { createLogger } from '../src/logger.ts';
import type { Trace } from '../src/support/inference.ts';
import type { answer } from '../src/support/answer.ts';
import { postgisImage } from '../test/integration/postgis-image.ts';
import { testEnv } from '../test/support/config.ts';
import { sign } from '../test/support/payment.ts';

let requests = 0;
let tokens = 0;
let phase = 'configuration';
const budget = 8;
type Actor = { id: string; token: string };
async function verify() {
  if (process.env.CI) throw new Error();
  const local = existsSync('.env')
    ? parseEnv(
        readFileSync('.env', 'utf8')
          .split(/\r?\n/)
          .filter((line) =>
            /^\s*(GROQ_API_KEY|GROQ_MODEL|SUPPORT_AI_[A-Z_]+)\s*=/.test(line),
          )
          .join('\n'),
      )
    : {};
  for (const key of [
    'GROQ_API_KEY',
    'GROQ_MODEL',
    'SUPPORT_AI_ENABLED',
    'SUPPORT_AI_DEADLINE_MS',
    'SUPPORT_AI_CONCURRENCY',
    'SUPPORT_AI_MAX_TOKENS',
    'SUPPORT_AI_COOLDOWN_MS',
  ]) {
    if (process.env[key] !== undefined) local[key] = process.env[key];
  }
  const supportAI = supportConfig(local);
  if (supportAI.state !== 'enabled') {
    console.error(
      'Set SUPPORT_AI_ENABLED=true and supply valid Groq configuration locally.',
    );
    throw new Error();
  }
  console.log({
    model: supportAI.model,
    deadlineMs: supportAI.deadlineMs,
    budget,
  });
  phase = 'isolated database startup';
  const pg = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  try {
    const config = loadConfig({
      ...testEnv,
      DATABASE_URL: pg.getConnectionUri(),
      ENABLE_EVAL_ENDPOINTS: 'true',
      LOG_LEVEL: 'silent',
    });
    const database = createDatabase(config.databaseUrl, createLogger('silent'));
    const traces: Trace[] = [];
    const app = createApp(
      { ...config, supportAI },
      {
        database,
        inference: {
          send: (url, init) => {
            if (requests >= budget) throw new Error();
            requests++;
            return fetch(url, init);
          },
          observe: (trace) => {
            traces.push(trace);
            tokens += trace.tokens;
          },
        },
      },
    );
    try {
      phase = 'migration';
      if ((await migrateToLatest(database.db)).error) throw new Error();
      phase = 'synthetic actors';
      async function post<T>(
        url: string,
        payload: object,
        actor?: Actor,
        headers: Record<string, string> = {},
      ) {
        const response = await app.inject({
          method: 'POST',
          url,
          payload,
          headers: {
            ...headers,
            ...(actor ? { authorization: 'Bearer ' + actor.token } : {}),
          },
        });
        if (response.statusCode >= 300) throw new Error();
        return response.json<T>();
      }
      const actors = await post<{ customers: Actor[]; restaurants: Actor[] }>(
        '/api/eval/actors',
        {
          customers: 1,
          restaurants: 1,
          riders: 1,
          near: { lat: 23.02, lng: 72.57 },
          rider_capacity: 1,
        },
      );
      const buyer = actors.customers[0]!;
      const store = actors.restaurants[0]!;
      phase = 'checkout';
      const { id } = await post<{ id: string }>(
        '/api/orders',
        { restaurant_id: store.id, total: 100 },
        buyer,
        { 'idempotency-key': randomUUID() },
      );
      async function ask(
        question: string,
        status: string,
        intent: string,
        expected: RegExp,
      ) {
        phase = 'authorized support';
        const result = await post<ReturnType<typeof answer>>(
          '/api/support/ask',
          { order_id: id, question },
          buyer,
        );
        const trace = traces.shift();
        const consistent =
          result.status === status &&
          result.intent === intent &&
          expected.test(result.answer);
        console.log(
          JSON.stringify({
            question,
            trace,
            mode: result.mode,
            status: result.status,
            intent: result.intent,
            answer: result.answer,
            tools_used: result.tools_used,
            consistent,
          }),
        );
        phase =
          trace?.outcome === 'assisted'
            ? 'unexpected interpretation or evidence'
            : (trace?.outcome ?? 'no inference');
        if (
          !consistent ||
          result.mode !== 'AI_ASSISTED' ||
          trace?.requests !== 2 ||
          !trace.selected.length
        )
          throw new Error();
      }
      await ask(
        'Where is my order?',
        'PLACED',
        'WHERE_IS_ORDER',
        /Payment is pending/,
      );
      phase = 'signed payment';
      const payment = {
        id: randomUUID(),
        type: 'payment.succeeded',
        data: { order_id: id, amount: 100 },
      };
      await post('/api/payments/webhook', payment, undefined, {
        'x-signature': sign(Buffer.from(JSON.stringify(payment))),
      });
      await sql`UPDATE payment_events SET processed_at=statement_timestamp()-interval '95 seconds' WHERE order_id=${id}`.execute(
        database.db,
      );
      await ask(
        'Why is my order delayed?',
        'PLACED',
        'DELAY_REASON',
        /since payment.*acceptance window has passed/,
      );
      phase = 'restaurant acceptance';
      await post(
        '/api/orders/' + id + '/status',
        { status: 'ACCEPTED' },
        store,
      );
      await ask(
        'How much longer should I expect to wait?',
        'ACCEPTED',
        'DELIVERY_ETA',
        /being prepared.*Estimated arrival/,
      );
      phase = 'ready for pickup';
      await post('/api/orders/' + id + '/status', { status: 'READY' }, store);
      await ask(
        'Has someone collected my food yet?',
        'READY',
        'ORDER_STATUS',
        /ready.*Pickup has not been recorded/,
      );
    } finally {
      await app.close();
    }
  } finally {
    await pg.stop();
  }
}

const watchdog = setTimeout(() => {
  console.error('Verification time limit reached', { requests, tokens });
  process.exit(1);
}, 120000);
try {
  await verify();
} catch {
  console.error('Live verification stopped during ' + phase);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  console.log({ requests, tokens });
}
