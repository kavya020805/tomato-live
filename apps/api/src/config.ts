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

  return {
    host,
    port,
    databaseUrl: readDatabaseUrl(env.DATABASE_URL),
    logLevel,
  };
}
