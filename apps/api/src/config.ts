import { isIP, isIPv4 } from 'node:net';

import { defaults } from './batching/planner.ts';

const logLevels = [
  'fatal',
  'error',
  'warn',
  'info',
  'debug',
  'trace',
  'silent',
] as const;

export type LogLevel = (typeof logLevels)[number];

export interface AppConfig {
  supportAI: ReturnType<typeof supportConfig>;
  dispatch: ReturnType<typeof dispatchConfig>;
  demo: ReturnType<typeof demoConfig>;
  tracking: ReturnType<typeof trackingConfig>;
  rateLimit: ReturnType<typeof rateLimitConfig>;
  trustedProxies: string[];
  host: string;
  port: number;
  databaseUrl: string;
  logLevel: LogLevel;
  jwtSecret: Buffer;
  paymentWebhookSecret: string;
  paymentWebhookToleranceSeconds: number;
  tokenLifetimeSeconds: number;
  enableEvalEndpoints: boolean;
}

// Only fixed messages belong in this error. Startup logs may display them.
export class ConfigError extends Error {}

export function readDatabaseUrl(
  value: string | undefined,
  key = 'DATABASE_URL',
): string {
  const message = `${key} must be a PostgreSQL URL with a hostname and database name.`;
  if (!value || /\s/.test(value)) throw new ConfigError(message);

  try {
    const url = new URL(value);
    if (
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !url.hostname ||
      !/^\/[^/]+$/.test(url.pathname) ||
      url.hash ||
      url.port === '0'
    ) {
      throw new ConfigError(message);
    }
    decodeURIComponent(`${url.username}:${url.password}${url.pathname}`);
  } catch {
    throw new ConfigError(message);
  }
  return value;
}

export function readWebhookSecret(value: string | undefined): string {
  if (!value?.trim())
    throw new ConfigError('PAYMENT_WEBHOOK_SECRET is required.');
  return value;
}

function integer(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  max: number,
) {
  const raw = env[key] ?? String(fallback);
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || value < min || value > max)
    throw new ConfigError(
      key + ' must be an integer from ' + min + ' to ' + max + '.',
    );
  return value;
}

function trackingConfig(env: NodeJS.ProcessEnv) {
  const direct = env.TRACKING_DATABASE_URL;
  return {
    listenerUrl: direct
      ? readDatabaseUrl(direct, 'TRACKING_DATABASE_URL')
      : readDatabaseUrl(env.DATABASE_URL),
    heartbeatMs: integer(env, 'TRACKING_HEARTBEAT_SECONDS', 15, 5, 60) * 1000,
    maxStreams: integer(env, 'TRACKING_MAX_STREAMS', 512, 1, 2000),
    maxStreamsPerActor: integer(
      env,
      'TRACKING_MAX_STREAMS_PER_ACTOR',
      4,
      1,
      20,
    ),
  };
}

function rateLimitConfig(env: NodeJS.ProcessEnv) {
  const flag = env.RATE_LIMIT_ENABLED ?? 'false';
  if (flag !== 'true' && flag !== 'false')
    throw new ConfigError('RATE_LIMIT_ENABLED must be true or false.');
  return {
    enabled: flag === 'true',
    cleanupMs: integer(env, 'RATE_LIMIT_CLEANUP_SECONDS', 60, 5, 3600) * 1000,
  };
}

function demoConfig(env: NodeJS.ProcessEnv) {
  const flag = env.DEMO_ENABLED ?? 'false';
  if (flag !== 'true' && flag !== 'false')
    throw new ConfigError('DEMO_ENABLED must be true or false.');
  const limits = {
    seconds: integer(env, 'DEMO_SESSION_SECONDS', 1800, 300, 3600),
    maxSessions: integer(env, 'DEMO_MAX_SESSIONS', 20, 1, 100),
  };
  return flag === 'true' ? limits : null;
}

function trustedProxies(value = '') {
  const entries = value.split(',').map((entry) => entry.trim());
  if (entries.length === 1 && !entries[0]) return [];
  for (const entry of entries) {
    const [address = '', prefix, extra] = entry.split('/');
    const bits = Number(prefix ?? 1);
    if (
      !isIP(address) ||
      extra !== undefined ||
      (prefix !== undefined && !/^[0-9]{1,3}$/.test(prefix)) ||
      bits < 1 ||
      bits > (isIPv4(address) ? 32 : 128)
    )
      throw new ConfigError(
        'TRUSTED_PROXIES must be a comma-separated list of IP addresses or CIDR ranges.',
      );
  }
  return entries;
}

export function batchingConfig(env: NodeJS.ProcessEnv) {
  const flag = env.BATCHING_ENABLED ?? 'false';
  if (flag !== 'true' && flag !== 'false')
    throw new ConfigError('BATCHING_ENABLED must be true or false.');
  const policy = {
    pickupMeters: integer(
      env,
      'BATCH_PICKUP_METERS',
      defaults.pickupMeters,
      1,
      3000,
    ),
    existingSeconds: integer(
      env,
      'BATCH_EXISTING_SECONDS',
      defaults.existingSeconds,
      1,
      300,
    ),
    newSeconds: integer(env, 'BATCH_NEW_SECONDS', defaults.newSeconds, 1, 600),
    detourPercent: integer(
      env,
      'BATCH_DETOUR_PERCENT',
      defaults.detourPercent,
      1,
      100,
    ),
    savingMeters: integer(
      env,
      'BATCH_SAVING_METERS',
      defaults.savingMeters,
      1,
      3000,
    ),
  };
  return flag === 'true' ? policy : null;
}

export function dispatchConfig(env: NodeJS.ProcessEnv) {
  const surge = env.SURGE_ENABLED ?? 'false';
  if (surge !== 'true' && surge !== 'false')
    throw new ConfigError('SURGE_ENABLED must be true or false.');
  const refreshMs = integer(env, 'SURGE_REFRESH_MS', 3000, 2000, 5000);
  const enabled = env.DISPATCH_WORKER_ENABLED ?? 'false';
  if (enabled !== 'false' && enabled !== 'true')
    throw new ConfigError('DISPATCH_WORKER_ENABLED must be true or false.');
  return {
    surge: surge === 'true' ? { refreshMs } : null,
    batching: batchingConfig(env),
    enabled: enabled === 'true',
    concurrency: integer(env, 'DISPATCH_WORKER_CONCURRENCY', 2, 1, 4),
    pollMs: integer(env, 'DISPATCH_POLL_INTERVAL_MS', 250, 50, 5000),
    radius: integer(env, 'DISPATCH_RADIUS_METERS', 3000, 1, 50000),
  };
}

export function supportConfig(env: NodeJS.ProcessEnv) {
  const flag = env.SUPPORT_AI_ENABLED ?? 'false';
  if (flag === 'false') return { state: 'disabled' } as const;
  const model = env.GROQ_MODEL ?? 'openai/gpt-oss-120b';
  const apiKey = env.GROQ_API_KEY?.trim();
  const invalid = { state: 'misconfigured' } as const;
  if (
    flag !== 'true' ||
    !apiKey ||
    !/^[!-~]{1,512}$/.test(apiKey) ||
    (model !== 'openai/gpt-oss-120b' && model !== 'openai/gpt-oss-20b')
  )
    return invalid;
  const demoFlag = env.DEMO_SUPPORT_AI_ENABLED ?? 'false';
  if (demoFlag !== 'true' && demoFlag !== 'false') return invalid;
  try {
    const dailyRequests = integer(
      env,
      'SUPPORT_AI_DAILY_REQUESTS',
      400,
      2,
      10000,
    );
    // Requests a day that demonstrations can never use.
    const reservedRequests = integer(
      env,
      'SUPPORT_AI_RESERVED_REQUESTS',
      200,
      0,
      10000,
    );
    if (reservedRequests > dailyRequests) return invalid;
    // Every limit has a ceiling, so no setting makes public use unlimited.
    const demo = {
      perSession: integer(env, 'DEMO_SUPPORT_AI_PER_SESSION', 2, 1, 10),
      perAddressHour: integer(env, 'DEMO_SUPPORT_AI_PER_IP_HOUR', 5, 1, 50),
      perDay: integer(env, 'DEMO_SUPPORT_AI_PER_DAY', 40, 1, 500),
    };
    return {
      state: 'enabled',
      model,
      apiKey,
      deadlineMs: integer(env, 'SUPPORT_AI_DEADLINE_MS', 7000, 500, 15000),
      concurrency: integer(env, 'SUPPORT_AI_CONCURRENCY', 4, 1, 32),
      tokens: integer(env, 'SUPPORT_AI_MAX_TOKENS', 512, 128, 1024),
      cooldownMs: integer(env, 'SUPPORT_AI_COOLDOWN_MS', 15000, 1000, 120000),
      dailyRequests,
      reservedRequests,
      demo: demoFlag === 'true' ? demo : null,
    } as const;
  } catch (error) {
    if (error instanceof ConfigError) return invalid;
    throw error;
  }
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const host = env.HOST ?? '127.0.0.1';
  const hostname = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
  if (
    !isIP(host) &&
    (host.length > 253 ||
      !host.split('.').every((label) => hostname.test(label)))
  ) {
    throw new ConfigError('HOST must be an IP address or a hostname.');
  }

  const portValue = env.PORT ?? '3000';
  const port = Number(portValue);
  if (!/^\d{1,5}$/.test(portValue) || port < 1 || port > 65_535) {
    throw new ConfigError('PORT must be an integer from 1 to 65535.');
  }

  const logLevel = logLevels.find(
    (level) => level === (env.LOG_LEVEL ?? 'info'),
  );
  if (!logLevel)
    throw new ConfigError('LOG_LEVEL is not a supported Pino level.');

  const encodedSecret = env.JWT_SECRET ?? '';
  const jwtSecret = Buffer.from(encodedSecret, 'base64url');
  if (
    jwtSecret.length !== 32 ||
    jwtSecret.toString('base64url') !== encodedSecret ||
    new Set(jwtSecret).size < 16
  ) {
    throw new ConfigError(
      'JWT_SECRET must be 32 random bytes encoded as base64url.',
    );
  }

  const tolerance = env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS ?? '300';
  const paymentWebhookToleranceSeconds = Number(tolerance);
  if (
    !/^\d+$/.test(tolerance) ||
    !Number.isSafeInteger(paymentWebhookToleranceSeconds)
  ) {
    throw new ConfigError(
      'PAYMENT_WEBHOOK_TOLERANCE_SECONDS must be a nonnegative integer.',
    );
  }
  const lifetime = env.JWT_TTL_SECONDS ?? '3600';
  const tokenLifetimeSeconds = Number(lifetime);
  if (
    !/^\d{1,5}$/.test(lifetime) ||
    tokenLifetimeSeconds < 60 ||
    tokenLifetimeSeconds > 28_800
  ) {
    throw new ConfigError(
      'JWT_TTL_SECONDS must be an integer from 60 to 28800.',
    );
  }

  const enableEvalEndpoints = env.ENABLE_EVAL_ENDPOINTS ?? 'false';
  if (enableEvalEndpoints !== 'true' && enableEvalEndpoints !== 'false') {
    throw new ConfigError('ENABLE_EVAL_ENDPOINTS must be true or false.');
  }

  return {
    supportAI: supportConfig(env),
    dispatch: dispatchConfig(env),
    demo: demoConfig(env),
    tracking: trackingConfig(env),
    rateLimit: rateLimitConfig(env),
    trustedProxies: trustedProxies(env.TRUSTED_PROXIES),
    host,
    port,
    databaseUrl: readDatabaseUrl(env.DATABASE_URL),
    logLevel,
    jwtSecret,
    paymentWebhookSecret: readWebhookSecret(env.PAYMENT_WEBHOOK_SECRET),
    paymentWebhookToleranceSeconds,
    tokenLifetimeSeconds,
    enableEvalEndpoints: enableEvalEndpoints === 'true',
  };
}
