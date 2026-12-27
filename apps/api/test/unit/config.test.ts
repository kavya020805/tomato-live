import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config.ts';
import { testEnv } from '../support/config.ts';

const { DATABASE_URL } = testEnv;

describe('loadConfig', () => {
  it('uses safe local defaults and allows deployment overrides', () => {
    expect(loadConfig(testEnv)).toEqual({
      demo: null,
      supportAI: { state: 'disabled' },
      dispatch: {
        surge: null,
        batching: null,
        enabled: false,
        concurrency: 2,
        pollMs: 250,
        radius: 3000,
      },
      tracking: {
        listenerUrl: DATABASE_URL,
        heartbeatMs: 15000,
        maxStreams: 512,
        maxStreamsPerActor: 4,
      },
      rateLimit: { enabled: false, cleanupMs: 60000 },
      trustedProxies: [],
      host: '127.0.0.1',
      port: 3000,
      databaseUrl: DATABASE_URL,
      logLevel: 'info',
      paymentWebhookSecret: testEnv.PAYMENT_WEBHOOK_SECRET,
      paymentWebhookToleranceSeconds: 300,
      jwtSecret: Buffer.from(testEnv.JWT_SECRET, 'base64url'),
      tokenLifetimeSeconds: 3600,
      enableEvalEndpoints: false,
    });
    expect(
      loadConfig({
        ...testEnv,
        HOST: '::',
        PORT: '8080',
        LOG_LEVEL: 'warn',
        JWT_TTL_SECONDS: '120',
        ENABLE_EVAL_ENDPOINTS: 'true',
      }),
    ).toMatchObject({
      host: '::',
      port: 8080,
      logLevel: 'warn',
      tokenLifetimeSeconds: 120,
      enableEvalEndpoints: true,
    });
  });

  it('bounds batching configuration and applies overrides only when enabled', () => {
    expect(
      loadConfig({
        ...testEnv,
        BATCHING_ENABLED: 'true',
        BATCH_PICKUP_METERS: '500',
      }).dispatch.batching,
    ).toEqual({
      pickupMeters: 500,
      existingSeconds: 180,
      newSeconds: 240,
      detourPercent: 30,
      savingMeters: 100,
    });
    for (const [key, value] of [
      ['BATCHING_ENABLED', '1'],
      ['BATCH_PICKUP_METERS', '0'],
      ['BATCH_EXISTING_SECONDS', '301'],
      ['BATCH_NEW_SECONDS', '1.5'],
      ['BATCH_DETOUR_PERCENT', '101'],
      ['BATCH_SAVING_METERS', '-1'],
    ] as const)
      expect(() => loadConfig({ ...testEnv, [key]: value })).toThrow(
        ConfigError,
      );
  });

  it('keeps demonstrations off unless enabled within their limits', () => {
    expect(loadConfig({ ...testEnv, DEMO_ENABLED: 'true' }).demo).toEqual({
      seconds: 1800,
      maxSessions: 20,
    });
    for (const [key, value] of [
      ['DEMO_ENABLED', 'yes'],
      ['DEMO_SESSION_SECONDS', '3601'],
      ['DEMO_MAX_SESSIONS', '0'],
    ] as const)
      expect(() => loadConfig({ ...testEnv, [key]: value })).toThrow(
        new RegExp(`^${key} must`),
      );
  });

  it('validates tracking limits and passes through the direct TLS URL', () => {
    const direct =
      'postgresql://db.example.test/tomato_live?sslmode=verify-full';
    expect(
      loadConfig({
        ...testEnv,
        TRACKING_DATABASE_URL: direct,
        TRACKING_HEARTBEAT_SECONDS: '60',
        TRACKING_MAX_STREAMS: '2000',
        TRACKING_MAX_STREAMS_PER_ACTOR: '20',
      }).tracking,
    ).toEqual({
      listenerUrl: direct,
      heartbeatMs: 60000,
      maxStreams: 2000,
      maxStreamsPerActor: 20,
    });
    for (const [key, value] of [
      ['TRACKING_DATABASE_URL', 'https://localhost/db'],
      ['TRACKING_HEARTBEAT_SECONDS', '4'],
      ['TRACKING_MAX_STREAMS', '2001'],
      ['TRACKING_MAX_STREAMS_PER_ACTOR', '0'],
    ] as const) {
      expect(() => loadConfig({ ...testEnv, [key]: value })).toThrow(
        new RegExp(`^${key} must`),
      );
    }
  });

  it('requires a separate nonblank webhook key and allows short provider keys', () => {
    for (const PAYMENT_WEBHOOK_SECRET of [undefined, '', ' ']) {
      expect(() => loadConfig({ ...testEnv, PAYMENT_WEBHOOK_SECRET })).toThrow(
        /^PAYMENT_WEBHOOK_SECRET/,
      );
    }
    expect(
      loadConfig({
        ...testEnv,
        PAYMENT_WEBHOOK_SECRET: 'x',
        PAYMENT_WEBHOOK_TOLERANCE_SECONDS: '0',
      }).paymentWebhookToleranceSeconds,
    ).toBe(0);
  });

  it.each(['', '-1', '1.5', '1e3', '9007199254740992'])(
    'rejects webhook tolerance %j',
    (PAYMENT_WEBHOOK_TOLERANCE_SECONDS) => {
      expect(() =>
        loadConfig({ ...testEnv, PAYMENT_WEBHOOK_TOLERANCE_SECONDS }),
      ).toThrow(/^PAYMENT_WEBHOOK_TOLERANCE_SECONDS/);
    },
  );

  it.each(['', '0', '65536', '3e3', '3000.5', ' 3000'])(
    'rejects PORT %j',
    (PORT) => {
      expect(() => loadConfig({ ...testEnv, PORT })).toThrow(/^PORT must/);
    },
  );

  it.each(['', 'http://localhost', 'localhost:3000'])(
    'rejects HOST %j',
    (HOST) => {
      expect(() => loadConfig({ ...testEnv, HOST })).toThrow(/^HOST must/);
    },
  );

  it('rejects an unknown log level', () => {
    expect(() => loadConfig({ ...testEnv, LOG_LEVEL: 'verbose' })).toThrow(
      /^LOG_LEVEL is/,
    );
  });

  it.each([
    '',
    'https://localhost/db',
    'postgresql://localhost',
    'postgresql://user:%XX@localhost/db',
  ])('rejects malformed database configuration', (url) => {
    expect(() => loadConfig({ ...testEnv, DATABASE_URL: url })).toThrow(
      /^DATABASE_URL must be a PostgreSQL URL with a hostname and database name\.$/,
    );
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({ JWT_SECRET: testEnv.JWT_SECRET })).toThrow(
      ConfigError,
    );
  });

  it('rejects a missing, noncanonical, short or visibly repetitive signing secret', () => {
    const messages = [
      '',
      'replace-with-generated-local-signing-key',
      'c2hvcnQ',
      Buffer.alloc(32).toString('base64url'),
      `${testEnv.JWT_SECRET}=`,
    ];
    for (const JWT_SECRET of messages) {
      expect(() => loadConfig({ DATABASE_URL, JWT_SECRET })).toThrow(
        /^JWT_SECRET must/,
      );
    }
    expect(() => loadConfig({ DATABASE_URL })).toThrow(/^JWT_SECRET must/);
  });

  it.each(['59', '28801', '1e3', '60.5', ' 60'])(
    'rejects JWT lifetime %j',
    (JWT_TTL_SECONDS) => {
      expect(() => loadConfig({ ...testEnv, JWT_TTL_SECONDS })).toThrow(
        /^JWT_TTL_SECONDS must/,
      );
    },
  );

  it('requires an explicit true or false for the evaluator flag', () => {
    expect(() =>
      loadConfig({ ...testEnv, ENABLE_EVAL_ENDPOINTS: 'TRUE' }),
    ).toThrow(/^ENABLE_EVAL_ENDPOINTS must/);
  });
});

it.each([
  ['DISPATCH_WORKER_ENABLED', '1'],
  ['DISPATCH_WORKER_CONCURRENCY', '5'],
  ['DISPATCH_WORKER_CONCURRENCY', '0'],
  ['DISPATCH_RADIUS_METERS', '50001'],
  ['DISPATCH_POLL_INTERVAL_MS', '49'],
  ['DISPATCH_POLL_INTERVAL_MS', '1.5'],
])('rejects invalid %s = %s', (key, value) => {
  expect(() => loadConfig({ ...testEnv, [key]: value })).toThrow(ConfigError);
});
