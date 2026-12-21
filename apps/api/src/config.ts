import { isIP } from 'node:net';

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

export function readDatabaseUrl(value: string | undefined): string {
  const message =
    'DATABASE_URL must be a PostgreSQL URL with a hostname and database name.';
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
