import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { readWebhookSecret } from '../src/config.ts';
import { maxTotal } from '../src/orders/schemas.ts';

export async function sendLocalPayment(
  base: string,
  orderId: string,
  amount: number,
  secret: string,
  eventId: string = 'evt_' + randomUUID(),
) {
  const url = new URL('/api/payments/webhook', base);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password
  )
    throw new Error('Expected a loopback server');
  const body = Buffer.from(
    JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount },
    }),
  );
  const seconds = Math.floor(Date.now() / 1000);
  const mac = createHmac('sha256', secret)
    .update(String(seconds) + '.')
    .update(body)
    .digest('hex');
  const response = await fetch(url, {
    method: 'POST',
    body,
    headers: {
      'content-type': 'application/json',
      'x-signature': 't=' + seconds + ',v1=' + mac,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  await response.body?.cancel();
  return response.status;
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        order: { type: 'string' },
        amount: { type: 'string' },
        event: { type: 'string' },
        url: { type: 'string' },
      },
    });
    const amount = Number(values.amount);
    if (
      !values.order ||
      !/^[1-9]\d*$/.test(values.amount ?? '') ||
      amount > maxTotal
    )
      throw new Error('Invalid arguments');
    const status = await sendLocalPayment(
      values.url ?? process.env.PAYMENT_API_URL ?? 'http://127.0.0.1:3000',
      values.order,
      amount,
      readWebhookSecret(process.env.PAYMENT_WEBHOOK_SECRET),
      values.event,
    );
    process.stdout.write('Payment webhook HTTP ' + status + '\n');
    if (status !== 200) process.exitCode = 1;
  } catch {
    process.stderr.write(
      'Use --order <uuid> --amount <paise> [--event <id>] [--url <loopback URL>]. Check the local server and PAYMENT_WEBHOOK_SECRET.\n',
    );
    process.exitCode = 1;
  }
}
