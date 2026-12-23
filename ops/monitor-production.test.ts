import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkEndpoint, validityResult } from './monitor-production.ts';

let origin: string;
let stalledRequests = 0;
const server = createServer((request, response) => {
  const json = { 'content-type': 'application/json' };
  switch (request.url) {
    case '/ready':
      response.writeHead(200, json).end('{"status":"ready"}');
      break;
    case '/unavailable':
      response.writeHead(503, json).end('{"status":"ready"}');
      break;
    case '/bad-json':
      response.writeHead(200, json).end('fixture-only-invalid-body');
      break;
    case '/wrong-status':
      response.writeHead(200, json).end('{"status":"ok"}');
      break;
    case '/incomplete-openapi':
      response
        .writeHead(200, json)
        .end(
          '{"openapi":"3.0.3","info":{"title":"Tomato Live API"},"paths":{"/api/actors/{id}":{"post":{"responses":{"200":{}}}}}}',
        );
      break;
    case '/redirect':
      response.writeHead(308, { location: '/wrong-target' }).end();
      break;
    case '/stall':
      stalledRequests += 1;
      response.writeHead(200, json).write('{"status":');
      break;
  }
});

beforeAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Fixture did not bind');
  origin = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
});

describe('production monitor', () => {
  const readiness = { status: 200, content: 'ready' } as const;

  it('accepts a valid readiness response and rejects a service error even with valid content', async () => {
    await expect(
      checkEndpoint(origin + '/ready', readiness),
    ).resolves.toMatchObject({
      result: 'Pass',
      status: 200,
      attempt: 1,
    });
    await expect(
      checkEndpoint(origin + '/unavailable', readiness),
    ).resolves.toMatchObject({
      result: 'Expected HTTP 200',
      status: 503,
      attempt: 1,
    });
  });

  it.each(['/bad-json', '/wrong-status'])(
    'rejects invalid readiness at %s',
    async (path) => {
      await expect(
        checkEndpoint(origin + path, readiness),
      ).resolves.toMatchObject({
        result: 'Invalid probe response',
        status: 200,
        attempt: 1,
      });
    },
  );

  it('requires the documented method as well as the OpenAPI path', async () => {
    await expect(
      checkEndpoint(origin + '/incomplete-openapi', {
        status: 200,
        content: 'openapi',
      }),
    ).resolves.toMatchObject({
      result: 'Missing OpenAPI operation GET /api/actors/{id}',
      status: 200,
    });
  });

  it('rejects an incorrect redirect without following it', async () => {
    await expect(
      checkEndpoint(origin + '/redirect', {
        status: 308,
        redirect: origin + '/ready',
      }),
    ).resolves.toMatchObject({
      result: 'Unexpected redirect target',
      status: 308,
      attempt: 1,
    });
  });

  it('stops reading a stalled body and retries once', async () => {
    await expect(
      checkEndpoint(origin + '/stall', readiness, {
        connectSeconds: 0.5,
        transferSeconds: 0.5,
        backoffMs: 25,
      }),
    ).resolves.toMatchObject({ result: 'Request timed out', attempt: 2 });
    expect(stalledRequests).toBe(2);
  });

  it('accepts exactly 24 hours and rejects shorter or currently invalid certificates', () => {
    const from = new Date('2026-12-23T05:00:00Z');
    const expires = new Date('2026-12-30T05:00:00Z');
    const cutoff = Date.parse('2026-12-29T05:00:00Z');
    expect(validityResult(from, expires, cutoff)).toBe('Pass');
    expect(validityResult(from, expires, cutoff + 1)).toBe(
      'Less than 24 hours remaining',
    );
    expect(validityResult(from, expires, expires.getTime())).toBe(
      'Outside validity interval',
    );
    expect(validityResult(from, expires, from.getTime() - 1)).toBe(
      'Outside validity interval',
    );
  });
});
