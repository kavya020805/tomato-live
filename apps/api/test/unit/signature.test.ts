import { webcrypto, randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { loadConfig } from '../../src/config.ts';
import { verifySignature } from '../../src/payments/signature.ts';
import { testEnv } from '../support/config.ts';
import { sign } from '../support/payment.ts';

const config = loadConfig(testEnv);
const now = 1800000000;
const body = Buffer.from(' { "id": "🍅" }\n');
const valid = sign(body, now);
const matches = (header?: string) => verifySignature(header, body, config, now);

it('accepts an independent Web Crypto signature with HTTP whitespace and uppercase hex', async () => {
  const key = await webcrypto.subtle.importKey(
    'raw',
    Buffer.from(config.paymentWebhookSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const digest = await webcrypto.subtle.sign(
    'HMAC',
    key,
    Buffer.from(String(now) + '.' + body.toString()),
  );
  expect(
    matches(
      ' t=' +
        now +
        ' \t, v1=' +
        Buffer.from(digest).toString('hex').toUpperCase() +
        ' ',
    ),
  ).toBe(true);
});

it('includes both time limits and rejects either side beyond them', () => {
  for (const delta of [-301, -300, 0, 300, 301]) {
    expect(matches(sign(body, now + delta))).toBe(Math.abs(delta) <= 300);
  }
});

it('rejects ambiguous or malformed fields and wrong keys', () => {
  const [t, v] = valid.split(',') as [string, string];
  for (const header of [
    undefined,
    '',
    t,
    v,
    t + ',v1=',
    't=,' + v,
    t + ',v2=' + v.slice(3),
    valid.slice(0, -1),
    valid + '0',
    valid.slice(0, -1) + 'z',
    valid + ',' + valid,
    valid + ',' + v,
    t + ',t=1,' + v,
    v + ',' + t,
    sign(body, now, randomBytes(24).toString('hex')),
  ]) {
    expect(matches(header)).toBe(false);
  }
});

it('rejects invalid seconds even with a matching MAC', () => {
  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(verifySignature(sign(body, value), body, config, value)).toBe(false);
  }
  expect(matches(valid.replace('t=', 't=0'))).toBe(false);
});
