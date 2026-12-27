import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  PostgreSqlContainer,
  type StartedPostgreSqlContainer,
} from '@testcontainers/postgresql';
import { sql } from 'kysely';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { openDatabase } from '../../src/db/database.ts';
import { migrateToLatest } from '../../src/db/migrations.ts';
import {
  changeOperator,
  readOperatorRequest,
} from '../../src/identity/operator.ts';
import { hashPassword } from '../../src/identity/passwords.ts';
import { createLogger } from '../../src/logger.ts';
import { testEnv } from '../support/config.ts';
import { postgisImage } from './postgis-image.ts';

const log = createLogger('silent');
const login = 'tomato-operations-owner';
const secret = () => randomBytes(30).toString('base64url');
let pg: StartedPostgreSqlContainer;
let db: ReturnType<typeof openDatabase>;
let restricted: ReturnType<typeof openDatabase>;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  pg = await new PostgreSqlContainer(postgisImage)
    .withPlatform('linux/amd64')
    .start();
  db = openDatabase(pg.getConnectionUri(), log);
  expect((await migrateToLatest(db)).error).toBeUndefined();
  // The command runs in the API container, so with its restricted role.
  const [, grants = ''] =
    /<<'SQL'\n([\s\S]*?)\nSQL\n/.exec(
      readFileSync('ops/release', 'utf8').replaceAll('\r\n', '\n'),
    ) ?? [];
  const password = randomUUID();
  await sql
    .raw(`CREATE ROLE tomato_api LOGIN PASSWORD '${password}'; ${grants}`)
    .execute(db);
  const url = new URL(pg.getConnectionUri());
  url.username = 'tomato_api';
  url.password = password;
  restricted = openDatabase(url.toString(), log);
  app = createApp(
    loadConfig({
      ...testEnv,
      DATABASE_URL: url.toString(),
      ENABLE_EVAL_ENDPOINTS: 'true',
      RATE_LIMIT_ENABLED: 'true',
      LOG_LEVEL: 'silent',
    }),
  );
  await app.ready();
});
afterAll(async () => {
  await Promise.all([app?.close(), restricted?.destroy(), db?.destroy()]);
  await pg?.stop();
});

const signIn = (password: string) =>
  app.inject({
    method: 'POST',
    url: '/api/auth/login',
    payload: { login, password },
  });
const operations = ['/api/admin/surge', '/api/admin/delays'];
const statuses = (token?: string) =>
  Promise.all(
    operations.map(
      async (url) =>
        (
          await app.inject({
            url,
            headers: token ? { authorization: `Bearer ${token}` } : {},
          })
        ).statusCode,
    ),
  );
const change = async (
  action: 'create' | 'rotate',
  password: string,
  name = login,
) =>
  changeOperator(restricted, {
    action,
    login: name,
    password_hash: await hashPassword(password),
  });

it('creates one administrator, rotates the password and switches it off', async () => {
  const first = secret();
  const second = secret();
  await expect(change('rotate', first)).rejects.toThrow(/No active/);
  expect(await change('create', first)).toBe('created');
  await expect(change('create', second)).rejects.toThrow(/already exists/);
  await expect(change('create', second, 'someone-else')).rejects.toThrow(
    /already active/,
  );

  const session = await signIn(first);
  expect(session.statusCode).toBe(200);
  const { access_token, actor } = session.json();
  expect(actor.role).toBe('ADMIN');
  expect(await statuses(access_token)).toEqual([200, 200]);

  expect(await change('rotate', second)).toBe('rotated');
  expect((await signIn(first)).statusCode).toBe(401);
  expect((await signIn(second)).statusCode).toBe(200);

  expect(await changeOperator(restricted, { action: 'disable', login })).toBe(
    'disabled',
  );
  expect((await signIn(second)).statusCode).toBe(401);
  // The open session ends with the account, not with its token.
  expect(await statuses(access_token)).toEqual([401, 401]);
});

it('keeps every other role and every visitor out of operations', async () => {
  const { customers, restaurants, riders } = (
    await app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: {
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 23.0337, lng: 72.5569 },
        rider_capacity: 2,
      },
    })
  ).json();
  for (const { token } of [customers[0], restaurants[0], riders[0]])
    expect(await statuses(token)).toEqual([403, 403]);
  expect(await statuses()).toEqual([401, 401]);
  const { paths } = (await app.inject('/docs/json')).json();
  expect(
    Object.keys(paths)
      .filter((path) => /admin|operator|register/i.test(path))
      .sort()
      .reverse(),
  ).toEqual(operations);
});

it('refuses anything but a real hash and never repeats it', () => {
  const password = secret();
  for (const request of [
    { action: 'create', login, password_hash: password },
    { action: 'create', login, password },
    { action: 'create', login },
    { action: 'create', login: 'UPPER', password_hash: password },
    { action: 'promote', login },
    password,
  ]) {
    let message = '';
    try {
      readOperatorRequest(JSON.stringify(request));
    } catch (error) {
      message = String(error);
    }
    expect(message).toMatch(/Argon2id/);
    expect(message).not.toContain(password);
  }
  expect(
    readOperatorRequest(JSON.stringify({ action: 'disable', login })),
  ).toEqual({ action: 'disable', login });
});
