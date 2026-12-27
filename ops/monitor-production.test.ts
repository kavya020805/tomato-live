import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkEndpoint,
  pageAssets,
  validityResult,
} from './monitor-production.ts';

let origin: string;
let stalledRequests = 0;
const page =
  '<!doctype html><html><head>' +
  '<script type="module" crossorigin src="/assets/index-G2bDc_u6.js"></script>' +
  '<link rel="stylesheet" crossorigin href="/assets/index-DmbEUYhC.css">' +
  '</head><body><div id="root"></div></body></html>';
const server = createServer((request, response) => {
  const json = { 'content-type': 'application/json' };
  const html = { 'content-type': 'text/html; charset=utf-8' };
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
    case '/page':
      response.writeHead(200, html).end(page);
      break;
    case '/page-without-assets':
      response.writeHead(200, html).end('<div id="root"></div>');
      break;
    case '/app.js':
      response
        .writeHead(200, { 'content-type': 'application/javascript' })
        .end('export {};');
      break;
    case '/page-as-script.js':
      response
        .writeHead(200, { 'content-type': 'application/javascript' })
        .end(page);
      break;
    case '/api/missing':
      response
        .writeHead(404, json)
        .end('{"error":{"code":"NOT_FOUND","message":"Route not found."}}');
      break;
    case '/api/fallback':
      response.writeHead(404, html).end(page);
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

  it('accepts the application page and names its own assets', async () => {
    const expected = { status: 200, content: 'page' } as const;
    await expect(
      checkEndpoint(origin + '/page', expected),
    ).resolves.toMatchObject({ result: 'Pass', assets: pageAssets(page) });
    expect(pageAssets(page)).toEqual({
      js: '/assets/index-G2bDc_u6.js',
      css: '/assets/index-DmbEUYhC.css',
    });
    for (const path of ['/page-without-assets', '/ready'])
      await expect(
        checkEndpoint(origin + path, expected),
      ).resolves.toMatchObject({ result: 'Invalid application HTML' });
  });

  it.each([
    ['/app.js', 'js', 'Pass'],
    ['/app.js', 'css', 'Unexpected asset media type'],
    ['/page', 'js', 'Unexpected asset media type'],
    ['/page-as-script.js', 'js', 'Asset has no content'],
  ] as const)('checks %s as %s', async (path, content, result) => {
    await expect(
      checkEndpoint(origin + path, { status: 200, content }),
    ).resolves.toMatchObject({ result });
  });

  it('requires JSON errors from the API and never the page', async () => {
    const expected = { status: 404, content: 'missing' } as const;
    await expect(
      checkEndpoint(origin + '/api/missing', expected),
    ).resolves.toMatchObject({ result: 'Pass', status: 404 });
    await expect(
      checkEndpoint(origin + '/api/fallback', expected),
    ).resolves.toMatchObject({ result: 'Expected JSON content type' });
    // A fallback that answers 200 is caught by the status alone.
    await expect(
      checkEndpoint(origin + '/page', expected),
    ).resolves.toMatchObject({ result: 'Expected HTTP 404' });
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
