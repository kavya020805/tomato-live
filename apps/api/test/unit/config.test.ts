import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config.ts';

const DATABASE_URL = 'postgresql://localhost/tomato_live';

describe('loadConfig', () => {
  it('uses safe local defaults and allows deployment overrides', () => {
    expect(loadConfig({ DATABASE_URL })).toEqual({
      host: '127.0.0.1',
      port: 3000,
      databaseUrl: DATABASE_URL,
      logLevel: 'info',
    });
    expect(
      loadConfig({ DATABASE_URL, HOST: '::', PORT: '8080', LOG_LEVEL: 'warn' }),
    ).toMatchObject({
      host: '::',
      port: 8080,
      logLevel: 'warn',
    });
  });

  it.each(['', '0', '65536', '3e3', '3000.5', ' 3000'])(
    'rejects PORT %j',
    (PORT) => {
      expect(() => loadConfig({ DATABASE_URL, PORT })).toThrow(ConfigError);
    },
  );

  it.each(['', 'http://localhost', 'localhost:3000'])(
    'rejects HOST %j',
    (HOST) => {
      expect(() => loadConfig({ DATABASE_URL, HOST })).toThrow(ConfigError);
    },
  );

  it('rejects an unknown log level', () => {
    expect(() => loadConfig({ DATABASE_URL, LOG_LEVEL: 'verbose' })).toThrow(
      ConfigError,
    );
  });

  it.each([
    '',
    'https://localhost/db',
    'postgresql://localhost',
    'postgresql://user:%XX@localhost/db',
  ])('rejects malformed database configuration', (url) => {
    expect(() => loadConfig({ DATABASE_URL: url })).toThrow(
      /^DATABASE_URL must be a PostgreSQL URL with a hostname and database name\.$/,
    );
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
  });
});
