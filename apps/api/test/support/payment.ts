import { createHmac } from 'node:crypto';
import { testEnv } from './config.ts';

export function sign(
  body: Buffer,
  timestamp = Math.floor(Date.now() / 1000),
  key = testEnv.PAYMENT_WEBHOOK_SECRET,
) {
  const bytes = Buffer.concat([Buffer.from(String(timestamp) + '.'), body]);
  return (
    't=' +
    timestamp +
    ',v1=' +
    createHmac('sha256', key).update(bytes).digest('hex')
  );
}
