import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  hashPassword,
  normalizeLogin,
  verifyPassword,
} from '../../src/identity/passwords.ts';

it('stores salted Argon2id hashes using the expected cost and verifies the exact password', async () => {
  const password = randomBytes(24).toString('base64url') + ' ';
  const first = await hashPassword(password);
  const second = await hashPassword(password);
  expect(first).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
  expect(first).not.toBe(second);
  expect(await verifyPassword(first, password)).toBe(true);
  expect(await verifyPassword(first, password.trim())).toBe(false);
});

it('normalizes surrounding spaces and login casing', () => {
  expect(normalizeLogin('  Demo-Customer  ')).toBe('demo-customer');
});
