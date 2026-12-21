import { createHmac, timingSafeEqual } from 'node:crypto';
import type { AppConfig } from '../config.ts';

type SigningConfig = Pick<
  AppConfig,
  'paymentWebhookSecret' | 'paymentWebhookToleranceSeconds'
>;

// Match the entire field so comma-joined duplicates and other versions fail closed.
const signature =
  /^[ \t]*t=(0|[1-9]\d{0,15})[ \t]*,[ \t]*v1=([0-9A-Fa-f]{64})[ \t]*$/;

export function verifySignature(
  header: string | undefined,
  body: Buffer,
  config: SigningConfig,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const match = signature.exec(header ?? '');
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (
    !Number.isSafeInteger(timestamp) ||
    Math.abs(nowSeconds - timestamp) > config.paymentWebhookToleranceSeconds
  )
    return false;
  const supplied = Buffer.from(match[2]!, 'hex');
  const expected = createHmac('sha256', config.paymentWebhookSecret)
    .update(match[1] + '.', 'ascii')
    .update(body)
    .digest();
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  );
}
