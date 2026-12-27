import { setTimeout as delay } from 'node:timers/promises';

/**
 * Starts the built API with a scripted model instead of the hosted one. The
 * selection, budgets, validation and answers around it are the real code. No
 * request leaves the container.
 */
const dist = '/app/apps/api/dist/';
const { createApp } = (await import(
  `${dist}app.js`
)) as typeof import('../apps/api/src/app.ts');
const { loadConfig } = (await import(
  `${dist}config.js`
)) as typeof import('../apps/api/src/config.ts');

const scripts = [
  [/collect/, 'get_order_timeline', 'ORDER_STATUS', 'TIMELINE'],
  [/assigned/, 'get_dispatch_history', 'ORDER_STATUS', 'DISPATCH'],
  [/why|delay|late/, 'classify_delay_reason', 'DELAY_REASON', 'DELAY'],
  [/long|when/, 'get_delivery_eta', 'DELIVERY_ETA', 'ETA'],
  [/./, 'get_order_status', 'WHERE_IS_ORDER', 'STATUS'],
] as const;

const send: typeof fetch = async (_, init) => {
  await delay(300);
  const { messages, tools } = JSON.parse(String(init?.body)) as {
    messages: { role: string; content: string }[];
    tools?: unknown;
  };
  const question = messages.find(({ role }) => role === 'user')!.content;
  const [, name, intent, claim] = scripts.find(([words]) =>
    words.test(question),
  )!;
  const message = tools
    ? {
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name, arguments: '{}' },
          },
        ],
      }
    : { content: JSON.stringify({ intent, claims: [claim] }) };
  return Response.json({
    choices: [
      {
        finish_reason: tools ? 'tool_calls' : 'stop',
        message: { role: 'assistant', ...message },
      },
    ],
    usage: { total_tokens: 1 },
  });
};

const config = loadConfig(process.env);
const app = createApp(config, { inference: { send } });
process.once('SIGTERM', () => void app.close());
await app.listen({ host: config.host, port: config.port });
