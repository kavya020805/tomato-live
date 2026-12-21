import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { createApp } from '../../src/app.ts';
import { loadConfig } from '../../src/config.ts';
import { testEnv } from '../support/config.ts';
import { sign } from '../support/payment.ts';

const app = createApp(loadConfig({ ...testEnv, LOG_LEVEL: 'silent' }));
afterAll(() => app.close());
const event = {
  id: 'evt_🍅',
  type: 'payment.succeeded',
  data: { order_id: randomUUID(), amount: 29800 },
};
const bytes = Buffer.from(JSON.stringify(event));
const signature = sign(bytes);
function send(payload: Buffer, headers: Record<string, string | string[]>) {
  return app.inject({
    method: 'POST',
    url: '/api/payments/webhook',
    payload,
    headers: { 'content-type': 'application/json', ...headers },
  });
}
async function reject(
  payload: Buffer,
  status = 400,
  headers: Record<string, string | string[]> = { 'x-signature': sign(payload) },
) {
  const response = await send(payload, headers);
  expect(response.statusCode).toBe(status);
  expect(response.json()).toMatchObject({
    error: {
      code: status === 401 ? 'INVALID_PAYMENT_SIGNATURE' : expect.any(String),
      request_id: expect.any(String),
    },
  });
}

it('authenticates before JSON parsing and rejects missing, forged, repeated or stale signatures', async () => {
  await reject(bytes, 401, {});
  for (const value of [
    [signature, signature],
    sign(bytes, 0),
    sign(bytes, Math.floor(Date.now() / 1000) + 600),
    sign(bytes, undefined, randomBytes(32).toString('hex')),
  ]) {
    await reject(bytes, 401, { 'x-signature': value });
  }
  await reject(Buffer.from('{'), 401, { 'x-signature': signature });
});

it('binds the signature to every original byte', async () => {
  for (const changed of [
    { ...event, id: 'evt_other' },
    { ...event, data: { ...event.data, order_id: randomUUID() } },
    { ...event, data: { ...event.data, amount: 1 } },
    { data: event.data, id: event.id, type: event.type },
  ])
    await reject(Buffer.from(JSON.stringify(changed)), 401, {
      'x-signature': signature,
    });
  await reject(Buffer.concat([bytes, Buffer.from(' ')]), 401, {
    'x-signature': signature,
  });
});

it('enforces byte and encoding limits', async () => {
  await reject(Buffer.alloc(8193, 32), 413);
  for (const type of [
    'text/plain',
    'application/json;charset=latin1',
    'application/json; charset=utf-8; charset=utf-8',
  ]) {
    await reject(bytes, 415, {
      'x-signature': signature,
      'content-type': type,
    });
  }
  for (const encoding of ['gzip', 'identity, identity', 'br']) {
    await reject(bytes, 415, {
      'x-signature': signature,
      'content-encoding': encoding,
    });
  }
  const invalid = Buffer.from(bytes);
  invalid[invalid.indexOf('🍅')] = 255;
  await reject(invalid);
});

it('rejects malformed signed JSON and invalid or extended events before database access', async () => {
  for (const raw of [
    '',
    'null',
    '{',
    '[]',
    bytes.toString().replace('29800', '29800.00000000000001'),
  ])
    await reject(Buffer.from(raw));
  for (const invalid of [
    ...[
      undefined,
      null,
      '',
      ' ',
      'a b',
      'x'.repeat(129),
      '\u0000',
      '\ud800',
      123,
    ].map((id) => ({ ...event, id })),
    { ...event, type: 'payment.failed' },
    { ...event, status: 'ACCEPTED' },
    { ...event, data: { ...event.data, status: 'SUCCEEDED' } },
    ...['invalid', 'urn:uuid:' + event.data.order_id].map((order_id) => ({
      ...event,
      data: { ...event.data, order_id },
    })),
    ...[undefined, 0, -1, 1.2, 10000001, '29800', null, true].map((amount) => ({
      ...event,
      data: { ...event.data, amount },
    })),
  ])
    await reject(Buffer.from(JSON.stringify(invalid)));
});
