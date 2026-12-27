import { createServer } from 'node:http';
import { expect } from 'vitest';
import { createApp } from '../../src/app.ts';
import { supportConfig, type AppConfig } from '../../src/config.ts';
import { createLogger } from '../../src/logger.ts';
import { createDatabase } from '../../src/db/database.ts';
import type { Trace } from '../../src/support/inference.ts';
import { aiEnv, call, planning, selection } from './provider.ts';

export async function withProvider(
  config: AppConfig,
  run: (env: {
    base: string;
    database: ReturnType<typeof createDatabase>;
    bodies: string[];
    traces: Trace[];
    close: () => Promise<void>;
    fixture: { beforePlan: () => Promise<void>; status: number };
  }) => Promise<void>,
  ai: NodeJS.ProcessEnv = {},
) {
  const fixture = { beforePlan: async () => {}, status: 200 };
  const bodies: string[] = [];
  const traces: Trace[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += String(chunk);
      bodies.push(body);
      const firstRound = Object.hasOwn(JSON.parse(body), 'tools');
      if (!firstRound) await fixture.beforePlan();
      res.writeHead(fixture.status, { 'content-type': 'application/json' });
      res.end(
        fixture.status !== 200
          ? 'private failure'
          : JSON.stringify(
              firstRound
                ? selection([call('get_delivery_eta')])
                : planning({ intent: 'DELIVERY_ETA', claims: ['ETA'] }),
            ),
      );
    } catch (error) {
      errors.push(error);
      res.destroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error();
  const database = createDatabase(config.databaseUrl, createLogger('silent'));
  const app = createApp(
    {
      ...config,
      supportAI: supportConfig({
        ...aiEnv,
        SUPPORT_AI_CONCURRENCY: '1',
        ...ai,
      }),
    },
    {
      database,
      inference: {
        send: (_, init) => fetch('http://127.0.0.1:' + address.port, init),
        observe: (t) => traces.push(t),
      },
    },
  );
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= Promise.resolve(app.close()));
  try {
    const base = await app.listen({ host: '127.0.0.1', port: 0 });
    await run({ base, database, bodies, traces, fixture, close });
    expect(errors).toEqual([]);
  } finally {
    await close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
