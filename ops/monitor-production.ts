import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const production = 'https://13.200.89.70';
const minimumLifetimeMs = 24 * 60 * 60 * 1000;
const transientCurlCodes = new Set([7, 18, 28, 52, 55, 56, 92]);
const timeouts = { connectSeconds: 4, transferSeconds: 8, backoffMs: 1000 };

// Public operations in docs/API_CONTRACT.md and the two service probes.
// Extra operations are fine. A missing one breaks a client.
const expectedOperations = [
  ['/api/actors/{id}', 'get'],
  ['/api/admin/delays', 'get'],
  ['/api/admin/surge', 'get'],
  ['/api/auth/login', 'post'],
  ['/api/auth/me', 'get'],
  ['/api/demo', 'get'],
  ['/api/eval/actors', 'post'],
  ['/api/orders', 'post'],
  ['/api/orders/{id}', 'get'],
  ['/api/orders/{id}/status', 'post'],
  ['/api/orders/{id}/track', 'get'],
  ['/api/payments/webhook', 'post'],
  ['/api/riders/{id}/location', 'post'],
  ['/api/riders/{id}/offers', 'get'],
  ['/api/riders/{id}/offers/{offerId}/accept', 'post'],
  ['/api/riders/{id}/route', 'get'],
  ['/api/support/ask', 'post'],
  ['/health', 'get'],
  ['/ready', 'get'],
] as const;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function json(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

type Expectation =
  | { status: 302 | 308; redirect: string }
  | {
      status: 200;
      content:
        | 'ok'
        | 'ready'
        | 'swagger'
        | 'openapi'
        | 'openapi-previous'
        | 'page'
        | 'js'
        | 'css';
    }
  | { status: 404; content: 'missing' };

const mediaTypes = {
  js: /^(application|text)\/javascript$/,
  css: /^text\/css$/,
};

/** The script and the style sheet that the page itself names. */
export function pageAssets(html: string) {
  const find = (pattern: RegExp) => pattern.exec(html)?.[1];
  return {
    js: find(/<script [^>]*src="(\/assets\/[\w-]+(?:\.[\w-]+)*\.js)"/),
    css: find(/<link [^>]*href="(\/assets\/[\w-]+(?:\.[\w-]+)*\.css)"/),
  };
}

function validate(
  expected: Expectation,
  metadata: Record<string, unknown>,
  body: string,
): string {
  if (metadata.response_code !== expected.status)
    return `Expected HTTP ${expected.status}`;
  if ('redirect' in expected) {
    return metadata.redirect_url === expected.redirect
      ? 'Pass'
      : 'Unexpected redirect target';
  }

  const mediaType = String(metadata.content_type)
    .split(';')[0]
    ?.trim()
    .toLowerCase();
  if (expected.content === 'js' || expected.content === 'css') {
    if (!mediaType || !mediaTypes[expected.content].test(mediaType))
      return 'Unexpected asset media type';
    return body.trim() && !/^\s*<!doctype/i.test(body)
      ? 'Pass'
      : 'Asset has no content';
  }
  if (expected.content === 'page') {
    const { js, css } = pageAssets(body);
    return mediaType === 'text/html' &&
      body.includes('<div id="root">') &&
      js &&
      css
      ? 'Pass'
      : 'Invalid application HTML';
  }
  if (expected.content === 'swagger') {
    return mediaType === 'text/html' &&
      /id=["']swagger-ui["']/.test(body) &&
      body.includes('swagger-ui-bundle.js')
      ? 'Pass'
      : 'Invalid Swagger UI HTML';
  }
  if (mediaType !== 'application/json') return 'Expected JSON content type';
  const document = record(json(body));
  // The page must never replace an answer of the API.
  if (expected.content === 'missing') {
    return record(document?.error)?.code === 'NOT_FOUND'
      ? 'Pass'
      : 'Invalid API error';
  }
  if (expected.content === 'ok' || expected.content === 'ready') {
    return document?.status === expected.content
      ? 'Pass'
      : 'Invalid probe response';
  }
  if (
    typeof document?.openapi !== 'string' ||
    !/^3\.\d+\.\d+$/.test(document.openapi) ||
    record(document.info)?.title !== 'Tomato Live API'
  ) {
    return 'Invalid OpenAPI document';
  }
  const paths = record(document.paths);
  const later = ['/api/admin/surge', '/api/demo', '/api/riders/{id}/route'];
  const required = expectedOperations.filter(
    ([path]) =>
      expected.content !== 'openapi-previous' || !later.includes(path),
  );
  const missing = required.find(([path, method]) => {
    const operation = record(record(paths?.[path])?.[method]);
    return !Object.keys(record(operation?.responses) ?? {}).length;
  });
  return missing
    ? `Missing OpenAPI operation ${missing[1].toUpperCase()} ${missing[0]}`
    : 'Pass';
}

export async function checkEndpoint(
  url: string,
  expected: Expectation,
  limits = timeouts,
) {
  for (const attempt of [1, 2]) {
    const start = performance.now();
    let output: string;
    try {
      const { stdout } = await run(
        'curl',
        [
          '--disable',
          '--silent',
          '--noproxy',
          '*',
          '--connect-timeout',
          String(limits.connectSeconds),
          '--max-time',
          String(limits.transferSeconds),
          '--max-filesize',
          '524288',
          '--write-out',
          '\n%{json}',
          url,
        ],
        {
          maxBuffer: 1024 * 1024,
          timeout: (limits.transferSeconds + 2) * 1000,
        },
      );
      output = stdout;
    } catch (error) {
      const code = record(error)?.code;
      if (
        attempt === 1 &&
        typeof code === 'number' &&
        transientCurlCodes.has(code)
      ) {
        await delay(limits.backoffMs);
        continue;
      }
      let result = 'curl failed to complete';
      if (code === 28 || record(error)?.killed === true)
        result = 'Request timed out';
      else if (code === 60 || code === 51)
        result = 'TLS trust or identity validation failed';
      else if (typeof code === 'number')
        result = `Transport failed (curl ${code})`;
      return {
        attempt,
        result,
        status: '—',
        latencyMs: Math.round(performance.now() - start),
      };
    }

    // curl emits one JSON metadata line after the body. Only fixed messages and measurements leave this process.
    const boundary = output.lastIndexOf('\n');
    const metadata = record(json(output.slice(boundary + 1)));
    if (
      boundary < 0 ||
      typeof metadata?.response_code !== 'number' ||
      typeof metadata.time_total !== 'number'
    ) {
      return {
        attempt,
        result: 'Invalid curl metadata',
        status: '—',
        latencyMs: Math.round(performance.now() - start),
      };
    }
    const certs = metadata.certs;
    const verified =
      url.startsWith('https:') && metadata.ssl_verify_result === 0;
    return {
      attempt,
      status: metadata.response_code,
      latencyMs: Math.round(metadata.time_total * 1000),
      result:
        url.startsWith('https:') && !verified
          ? 'TLS verification result unavailable'
          : validate(expected, metadata, output.slice(0, boundary)),
      assets:
        'content' in expected && expected.content === 'page'
          ? pageAssets(output.slice(0, boundary))
          : undefined,
      leaf:
        verified && typeof certs === 'string'
          ? certs.match(
              /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/,
            )?.[0]
          : undefined,
    };
  }
  throw new Error('Retry limit exhausted');
}

export function validityResult(
  validFrom: Date,
  validTo: Date,
  now: number,
): string {
  if (now < validFrom.getTime() || now >= validTo.getTime())
    return 'Outside validity interval';
  return validTo.getTime() - now < minimumLifetimeMs
    ? 'Less than 24 hours remaining'
    : 'Pass';
}

function certificateReport(leaf: string | undefined, ip: string, now: number) {
  if (!leaf) return { result: 'No verified peer certificate', lines: [] };
  try {
    const cert = new X509Certificate(leaf);
    const sanMatches = cert.checkIP(ip) === ip;
    const issuer = cert.issuer
      .replaceAll('\n', ', ')
      .replace(/[^\p{L}\p{N} .,'=_()-]/gu, '?')
      .slice(0, 200);
    return {
      result: sanMatches
        ? validityResult(cert.validFromDate, cert.validToDate, now)
        : 'IP SAN mismatch',
      lines: [
        '- Certificate chain trusted by the runner or workstation CA store',
        `- IP SAN ${sanMatches ? 'matched' : 'did not match'} \`${ip}\``,
        `- Issuer \`${issuer}\``,
        `- Valid from ${cert.validFromDate.toISOString()}`,
        `- Expires ${cert.validToDate.toISOString()}`,
        `- Remaining lifetime ${((cert.validToDate.getTime() - now) / 3_600_000).toFixed(2)} hours`,
      ],
    };
  } catch {
    return { result: 'Could not read peer certificate', lines: [] };
  }
}

async function main() {
  const checkedAt = new Date();
  type Check = readonly [label: string, url: string, expected: Expectation];
  const page = { status: 200, content: 'page' } as const;
  // Remove with the first release that serves the page at the root. Until then
  // the previous layout, a redirect to /docs, is just as correct.
  const root = await checkEndpoint(production + '/', page);
  const previous = root.status === 302;
  const checks: Check[] = [
    [
      'HTTP /ready',
      production.replace('https:', 'http:') + '/ready',
      { status: 308, redirect: production + '/ready' },
    ],
    previous
      ? [
          'HTTPS / (previous layout)',
          production + '/',
          { status: 302, redirect: production + '/docs' },
        ]
      : ['HTTPS /', production + '/', page],
    ['/health', production + '/health', { status: 200, content: 'ok' }],
    ['/ready', production + '/ready', { status: 200, content: 'ready' }],
    ['/docs', production + '/docs', { status: 200, content: 'swagger' }],
    [
      '/docs/json',
      production + '/docs/json',
      { status: 200, content: previous ? 'openapi-previous' : 'openapi' },
    ],
    [
      'API 404',
      production + '/api/monitor-missing-route',
      { status: 404, content: 'missing' },
    ],
  ];
  if (!previous) {
    checks.push(
      ['/demo', production + '/demo', page],
      ['/operations', production + '/operations', page],
    );
    for (const kind of ['js', 'css'] as const)
      checks.push([
        `Page ${kind}`,
        production + (root.assets?.[kind] ?? '/assets/missing'),
        { status: 200, content: kind },
      ]);
  }
  const rows = [];
  let leaf: string | undefined;
  for (const [label, url, expected] of checks) {
    const outcome = await checkEndpoint(url, expected);
    rows.push({ label, ...outcome });
    leaf ??= outcome.leaf;
  }
  const certificate = certificateReport(
    leaf,
    new URL(production).hostname,
    Date.now(),
  );
  const passed =
    rows.every(({ result }) => result === 'Pass') &&
    certificate.result === 'Pass';
  const report = [
    '# Production availability',
    '',
    `Checked at ${checkedAt.toISOString()} (UTC)`,
    '',
    '| Endpoint | HTTP | Latency (ms) | Attempts | Result |',
    '| --- | ---: | ---: | ---: | --- |',
    ...rows.map(
      ({ label, status, latencyMs, attempt, result }) =>
        `| ${label} | ${status} | ${latencyMs} | ${attempt} | ${result} |`,
    ),
    '',
    `TLS certificate check **${certificate.result}**`,
    '',
    ...certificate.lines,
    '',
    `Overall result **${passed ? 'PASS' : 'FAIL'}**`,
    '',
  ].join('\n');
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY)
    await appendFile(process.env.GITHUB_STEP_SUMMARY, report);
  if (!passed) process.exitCode = 1;
}

if (import.meta.main) {
  try {
    await main();
  } catch {
    console.error('Production monitor could not complete.');
    process.exitCode = 1;
  }
}
