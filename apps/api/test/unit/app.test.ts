import { Agent, get } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { createLogger } from '../../src/logger.ts';
import { createDatabase } from '../../src/db/database.ts';
import { testEnv } from '../support/config.ts';

const config = loadConfig({
  ...testEnv,
  LOG_LEVEL: 'silent',
});

describe('Phase 0 routes', () => {
  const check = vi.fn<() => Promise<boolean>>();
  const close = vi.fn<() => Promise<void>>();
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    check.mockReset().mockResolvedValue(true);
    close.mockReset().mockResolvedValue(undefined);
    const database = createDatabase(config.databaseUrl, createLogger('silent'));
    close.mockImplementation(() => database.close());
    app = createApp(config, { database: { ...database, check, close } });
  });

  afterEach(async () => {
    await app.close();
  });

  it('reports process liveness independently of database readiness', async () => {
    check.mockRejectedValue(new Error('Connection failed'));
    const response = await app.inject('/health');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    expect(check).not.toHaveBeenCalled();
  });

  it('serves readiness when the dependency probe succeeds', async () => {
    const response = await app.inject('/ready');
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ready' });
    expect(check).toHaveBeenCalledOnce();
  });

  it('returns a generic 503 when a database query fails', async () => {
    check.mockRejectedValue(new Error('Internal database details'));
    const response = await app.inject('/ready');
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({
      error: {
        code: 'DATABASE_UNAVAILABLE',
        message: 'The database is not ready.',
        request_id: response.headers['x-request-id'],
      },
    });
  });

  it('returns a generic 503 when the dependency probe returns false', async () => {
    check.mockResolvedValue(false);
    expect((await app.inject('/ready')).statusCode).toBe(503);
  });

  it('generates request IDs and includes the same ID in a 404 response', async () => {
    const response = await app.inject({
      url: '/not-a-route',
      headers: { 'x-request-id': 'untrusted-id' },
    });
    const other = await app.inject('/health');
    const requestId = response.headers['x-request-id'];
    expect(requestId).toMatch(
      /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/,
    );
    expect(requestId).not.toBe(other.headers['x-request-id']);
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found.',
        request_id: requestId,
      },
    });
  });

  it('serves OpenAPI for the implemented probes and renders Swagger UI', async () => {
    const response = await app.inject('/docs/json');
    expect(response.statusCode).toBe(200);
    const document = response.json<{
      openapi: string;
      paths: Record<string, unknown>;
    }>();
    expect(document.openapi).toMatch(/^3\./);
    expect(Object.keys(document.paths).sort()).toEqual([
      '/api/actors/{id}',
      '/api/admin/delays',
      '/api/admin/surge',
      '/api/auth/login',
      '/api/auth/me',
      '/api/demo',
      '/api/orders',
      '/api/orders/{id}',
      '/api/orders/{id}/status',
      '/api/orders/{id}/track',
      '/api/payments/webhook',
      '/api/riders/{id}/location',
      '/api/riders/{id}/offers',
      '/api/riders/{id}/offers/{offerId}/accept',
      '/api/riders/{id}/route',
      '/api/support/ask',
      '/health',
      '/ready',
    ]);
    expect(document.paths['/api/orders/{id}/track']).toMatchObject({
      get: {
        responses: {
          200: {
            content: { 'text/event-stream': { schema: { type: 'string' } } },
          },
        },
      },
    });
    expect(
      document.paths['/api/riders/{id}/offers/{offerId}/accept'],
    ).toMatchObject({
      post: {
        requestBody: { required: false },
        security: [{ bearerAuth: [] }],
      },
    });
    expect(document.paths['/api/riders/{id}/location']).toMatchObject({
      post: {
        security: [{ bearerAuth: [] }],
        responses: { 200: expect.any(Object), 409: expect.any(Object) },
      },
    });
    expect(document.paths['/api/payments/webhook']).toMatchObject({
      post: {
        security: [],
        parameters: expect.arrayContaining([
          expect.objectContaining({
            name: 'x-signature',
            in: 'header',
            required: true,
          }),
        ]),
        requestBody: { content: { 'application/json': {} } },
      },
    });
    expect(document.paths['/api/orders']).toMatchObject({
      post: {
        security: [{ bearerAuth: [] }],
        parameters: expect.arrayContaining([
          expect.objectContaining({
            in: 'header',
            name: 'idempotency-key',
            required: true,
          }),
        ]),
        responses: {
          200: expect.any(Object),
          201: expect.any(Object),
          409: expect.any(Object),
        },
      },
    });
    expect(document.paths['/api/orders/{id}']).toMatchObject({
      get: {
        security: [{ bearerAuth: [] }],
        responses: { 200: expect.any(Object), 404: expect.any(Object) },
      },
    });
    expect(document.paths['/api/orders/{id}/status']).toMatchObject({
      post: {
        security: [{ bearerAuth: [] }],
        responses: { 200: expect.any(Object), 409: expect.any(Object) },
      },
    });
    const page = await app.inject('/docs');
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('Swagger UI');
    const asset = await app.inject('/docs/static/swagger-ui-bundle.js');
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['content-type']).toContain('javascript');
  });

  it('drains an in-flight response without waiting for the keep-alive client to disconnect', async () => {
    const agent = new Agent({ keepAlive: true });
    const gate = Promise.withResolvers<boolean>();
    check.mockReturnValueOnce(gate.promise);
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const response = new Promise<string>((resolve, reject) => {
        get(url + '/ready', { agent }, (res) => {
          let body = '';
          res.on('data', (chunk) => {
            body += chunk;
          });
          res.on('end', () => resolve(body));
          res.on('error', reject);
        }).on('error', reject);
      });
      await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
      const shutdown = app.close();
      await vi.waitFor(() => expect(app.server.listening).toBe(false));
      gate.resolve(true);
      expect(JSON.parse(await response)).toEqual({ status: 'ready' });
      await vi.waitFor(() =>
        expect(Object.keys(agent.freeSockets)).toHaveLength(0),
      );
      await shutdown;
      expect(close).toHaveBeenCalledOnce();
    } finally {
      gate.resolve(true);
      agent.destroy();
    }
  });

  it('closes the database once when the application shuts down', async () => {
    await app.ready();
    await app.close();
    await app.close();
    expect(close).toHaveBeenCalledOnce();
  });

  it('returns a safe envelope for unexpected request failures', async () => {
    app.get('/test-error', async () => {
      throw new Error('Internal implementation detail');
    });
    const response = await app.inject('/test-error');
    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred.',
        request_id: response.headers['x-request-id'],
      },
    });
  });

  it('rejects oversized bodies before calling the handler', async () => {
    const handler = vi.fn(() => ({ ok: true }));
    app.post('/test-body', handler);
    const response = await app.inject({
      method: 'POST',
      url: '/test-body',
      payload: { value: 'x'.repeat(64 * 1024) },
    });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({
      error: { code: 'PAYLOAD_TOO_LARGE' },
    });
    expect(handler).not.toHaveBeenCalled();
  });
});

it('correlates structured logs and omits sensitive request and error data', async () => {
  const output: string[] = [];
  const logger = createLogger('info', { write: (line) => output.push(line) });
  const database = createDatabase(config.databaseUrl, logger);
  const app = createApp(config, {
    logger,
    database: {
      ...database,
      async check() {
        throw new Error('sensitive-database-detail');
      },
    },
  });
  try {
    const response = await app.inject({
      url: '/ready?credential=sensitive-query-value',
      headers: { authorization: 'Bearer sensitive-header-value' },
    });
    expect(response.statusCode).toBe(503);
    const id = response.headers['x-request-id'];
    expect(output.join('')).toContain(`"request_id":"${id}"`);
    expect(output.join('')).toContain('Database readiness check failed');
    expect(output.join('')).not.toMatch(/sensitive-|authorization/);
  } finally {
    await app.close();
  }
});
