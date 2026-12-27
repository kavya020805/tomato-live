import { randomUUID } from 'node:crypto';
import { createDemand } from '../../../ops/local-demand.ts';
import {
  bearer,
  createSession,
  endSession,
  expect,
  expectAccessible,
  stackSecret,
  strip,
  test,
} from './support.ts';

test('keeps two demonstrations and their roles apart', async ({ request }) => {
  const [a, b] = [await createSession(request), await createSession(request)];
  const send = (token: string, path: string, data: unknown = {}) =>
    request.post(path, { headers: bearer(token), data });
  const created = await request.post('/api/orders', {
    headers: { ...bearer(a.customer.token), 'idempotency-key': randomUUID() },
    data: {
      restaurant_id: a.restaurant.id,
      items: [{ name: 'Paneer thali', quantity: 1, unit_price: 24900 }],
    },
  });
  const { id } = (await created.json()) as { id: string };
  const pay = `/api/demo/orders/${id}/payment`;
  const status = `/api/orders/${id}/status`;

  expect((await request.post(pay)).status()).toBe(401);
  expect((await send(b.customer.token, pay)).status()).toBe(404);
  for (const token of [a.restaurant.token, a.rider.token])
    expect((await send(token, pay)).status()).toBe(403);
  expect((await send(a.customer.token, pay)).ok()).toBe(true);

  const accept = { status: 'ACCEPTED' };
  for (const token of [a.customer.token, a.rider.token])
    expect((await send(token, status, accept)).status()).toBe(403);
  expect((await send(b.restaurant.token, status, accept)).status()).toBe(404);
  await send(a.restaurant.token, status, accept);
  await send(a.restaurant.token, status, { status: 'READY' });

  // Only the rider of the other demonstration is online, next to the order.
  await send(b.rider.token, `/api/riders/${b.rider.id}/location`, {
    ...a.restaurant.location,
  });
  await new Promise((resolve) => setTimeout(resolve, 5000));
  const offers = await request.get(`/api/riders/${b.rider.id}/offers`, {
    headers: bearer(b.rider.token),
  });
  expect(await offers.json()).toEqual({ offers: [] });

  for (const token of [a.customer.token, a.rider.token, a.restaurant.token])
    for (const path of ['/api/admin/surge', '/api/admin/delays'])
      expect(
        (await request.get(path, { headers: bearer(token) })).status(),
      ).toBe(403);
  expect((await request.get('/api/admin/surge')).status()).toBe(401);

  await endSession(request, a);
  await endSession(request, b);
  // The tokens of an ended demonstration cannot start anything new.
  const late = await request.post('/api/orders', {
    headers: { ...bearer(a.customer.token), 'idempotency-key': randomUUID() },
    data: {
      restaurant_id: a.restaurant.id,
      items: [{ name: 'Paneer thali', quantity: 1, unit_price: 24900 }],
    },
  });
  expect(late.ok()).toBe(false);
});

test('shows the demand of the city to operators only', async ({
  page,
  baseURL,
  problems,
}) => {
  const waiting = await createDemand(
    baseURL!,
    stackSecret('PAYMENT_WEBHOOK_SECRET'),
  );
  await page.goto('/operations');
  await expect(
    page.getByRole('heading', { name: 'No evidence yet' }),
  ).toBeVisible();
  await expect(page.getByText(/private to operators/)).toBeVisible();
  await expectAccessible(page, 'visitor');

  await page.getByRole('button', { name: 'Operator sign-in' }).click();
  await page.getByLabel('Login').fill('demo-admin');
  await page.getByLabel('Password').fill('not the password');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('wrong');
  expect(problems.every((text) => text.includes('401'))).toBe(true);
  problems.length = 0;

  await page.getByLabel('Login').fill('demo-admin');
  await page.getByLabel('Password').fill(stackSecret('DEMO_ADMIN_PASSWORD'));
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'The whole city' }),
  ).toBeVisible();
  await expect
    .poll(async () => Number(await strip(page, 'Waiting orders').innerText()))
    .toBeGreaterThanOrEqual(waiting);
  await expect(strip(page, 'Highest pressure')).toHaveText('Critical');
  const zones = page.getByRole('list', { name: 'Zones' });
  await zones.getByRole('button').first().click();
  await expect(zones).toContainText('No free rider at all');
  await expect(page.locator('.map-panel')).toHaveAttribute(
    'data-zones',
    String(await zones.getByRole('button').count()),
  );
  // Neither people nor single orders are part of this view.
  await expect(zones).not.toContainText(/customer|restaurant/i);
  await expectAccessible(page, 'demand');
  await page.getByRole('button', { name: 'Delays' }).click();
  await expect(page.getByRole('heading', { name: 'Reasons' })).toBeVisible();
  await expectAccessible(page, 'delays');
  // Nothing about the operator is stored, so a reload signs out.
  expect(
    await page.evaluate(() => [localStorage.length, sessionStorage.length]),
  ).toEqual([0, 0]);
  await page.reload();
  await expect(
    page.getByRole('heading', { name: 'No evidence yet' }),
  ).toBeVisible();
});

test('routes the page and the API on one origin', async ({ request }) => {
  const get = (path: string) => request.get(path, { maxRedirects: 0 });
  for (const path of ['/', '/demo', '/operations']) {
    const response = await get(path);
    expect(response.headers()).toMatchObject({
      'content-type': 'text/html',
      'cache-control': 'no-cache',
      'content-security-policy': expect.stringContaining("default-src 'self'"),
    });
  }
  for (const path of ['/health', '/ready', '/docs/json', '/api/demo'])
    expect(await (await get(path)).json()).toBeInstanceOf(Object);
  expect((await get('/docs')).status()).toBeLessThan(400);
  // No page ever stands in for an API error.
  for (const path of ['/api/nope', '/nope']) {
    const response = await get(path);
    expect(response.status()).toBe(404);
    expect(await response.json()).toHaveProperty('error.code');
  }
  const unsigned = await request.post('/api/payments/webhook', {
    data: { id: 'x' },
  });
  expect(unsigned.status()).toBe(401);
  expect(await unsigned.json()).toHaveProperty('error.code');

  const html = await (await get('/')).text();
  const [, script] = /src="(\/assets\/[^"]+\.js)"/.exec(html)!;
  const asset = await get(script!);
  expect(asset.headers()['cache-control']).toContain('immutable');
  expect((await get('/assets/none.js')).status()).toBe(404);
});
