import { devices } from '@playwright/test';
import {
  bearer,
  expect,
  fact,
  guide,
  offered,
  openDemo,
  press,
  role,
  sessionOf,
  startDemo,
  strip,
  test,
} from './support.ts';

test('delivers a real order, one confirmed step at a time', async ({
  page,
  request,
}) => {
  const writes: string[] = [];
  const streams: string[] = [];
  page.on('request', (sent) => {
    const { pathname } = new URL(sent.url());
    if (sent.method() !== 'GET') writes.push(pathname);
    if (pathname.endsWith('/track')) streams.push(sent.url());
    expect(sent.url()).not.toMatch(/token|eyJ/i);
  });
  await openDemo(page);
  expect(writes).toEqual([]);
  await startDemo(page);
  const session = (await sessionOf(page))!;

  await press(page, 'Place order');
  await offered(page, /^Pay ₹349/);
  await expect(strip(page, 'Payment')).toHaveText('Pending');
  await expect(strip(page, 'Live tracking')).toHaveText('Connected');
  const orderId = (await page
    .locator('.facts .mono')
    .first()
    .getAttribute('title'))!;
  const order = async () =>
    (await (
      await request.get(`/api/orders/${orderId}`, {
        headers: bearer(session.customer.token),
      })
    ).json()) as { status: string; payment_status: string };

  // An unpaid order cannot be accepted, neither here nor at the server.
  await role(page, 'Restaurant');
  const ticket = page.getByRole('region', { name: 'Order 1' });
  await expect(ticket.getByRole('button', { name: 'Accept' })).toBeDisabled();
  const early = await request.post(`/api/orders/${orderId}/status`, {
    headers: bearer(session.restaurant.token),
    data: { status: 'ACCEPTED' },
  });
  expect(early.status()).toBe(409);

  await role(page, 'Customer');
  await page.locator('.detail').getByRole('button', { name: /^Pay/ }).click();
  await expect(strip(page, 'Payment')).toHaveText('Settled');
  expect(await order()).toMatchObject({
    status: 'PLACED',
    payment_status: 'SUCCEEDED',
  });
  await expect(page.locator('.lead-value')).toContainText('min');

  await role(page, 'Restaurant');
  await ticket.getByRole('button', { name: 'Accept' }).click();
  await ticket.getByRole('button', { name: 'Mark READY' }).click();
  await expect(ticket).toContainText('Dispatch is looking for a rider');

  await role(page, 'Rider');
  await page.getByRole('button', { name: 'Go online' }).first().click();
  // Only the separate worker process can create this offer.
  const offer = page.getByRole('list', { name: 'Offers' });
  await expect(offer).toContainText('Order 1', { timeout: 30_000 });
  await offer.getByRole('button', { name: 'Accept' }).click();
  await expect(page.locator('.slots')).toContainText('1 of 2');
  await expect(page.locator('.stops li')).toHaveText(
    /Collect order 1 at the restaurant/,
  );

  // The customer learns about the rider through the stream alone.
  await role(page, 'Customer');
  await expect(page.locator('.stage')).toHaveText('Rider assigned');
  await expect(fact(page, 'Last position')).toContainText('ago');
  const left = async () =>
    Number(/(\d+) m to go/.exec(await guide(page).innerText())?.[1] ?? NaN);
  await press(page, 'Start riding');
  await expect.poll(left).toBeGreaterThan(0);
  const first = await left();
  await expect.poll(left, { timeout: 12_000 }).toBeLessThan(first);

  await role(page, 'Support');
  await page.getByRole('button', { name: 'Is a rider assigned?' }).click();
  const answers = page.getByRole('list', { name: 'Answers' });
  await expect(answers).toContainText('rider is assigned');
  await expect(answers).toContainText('Verified rules');
  await expect(answers).toContainText('Checked order status');

  await offered(page, 'Confirm pickup', 45_000);
  await press(page, 'Confirm pickup');
  await expect(strip(page, 'Order')).toHaveText('On the way');
  await press(page, 'Start riding');
  await offered(page, 'Confirm delivery', 75_000);
  await press(page, 'Confirm delivery');

  await expect(guide(page)).toContainText('2 of 2 slots free again');
  await expect(strip(page, 'Live tracking')).toHaveText('Finished');
  await role(page, 'Customer');
  await expect(page.locator('.lead-value')).toHaveText('Delivered');
  await expect(fact(page, 'Last position')).toHaveText('No longer shared');
  expect((await order()).status).toBe('DELIVERED');
  await role(page, 'Log');
  await expect(
    page.getByRole('list', { name: 'Confirmed steps' }).getByRole('listitem'),
  ).toContainText(
    [
      'Created one customer',
      'with an idempotency key',
      'the webhook settled it',
      'accepted the paid order',
      'queued it for dispatch',
      'is online',
      'The dispatch worker offered',
      'accepted the offer',
      'reached the restaurant',
      'collected the food',
      'reached the customer',
      'delivered the order',
      '2 of 2 slots free again',
    ].reverse(),
  );

  // The finished stream stays closed, and the rider stops reporting.
  const before = [streams.length, writes.length];
  await page.waitForTimeout(7000);
  expect([streams.length, writes.length]).toEqual(before);
  expect(streams).toHaveLength(1);
});

test.describe('phone', () => {
  const { viewport, isMobile, hasTouch, deviceScaleFactor, userAgent } =
    devices['Pixel 7'];
  test.use({ viewport, isMobile, hasTouch, deviceScaleFactor, userAgent });

  test('delivers by itself with autoplay', async ({ page }) => {
    await startDemo(page);
    const sheet = page.locator('.sheet-handle');
    await sheet.tap();
    await role(page, 'Rider');
    await expect(
      page.locator('.detail').getByRole('button', { name: 'Go online' }),
    ).toBeInViewport({ ratio: 1 });
    await sheet.tap();
    const small = await page
      .locator('.dock button:visible, .topbar button, .sheet-handle')
      .evaluateAll((all) =>
        all
          .map((e) => e.getBoundingClientRect())
          .filter((box) => box.width < 44 || box.height < 44),
      );
    expect(small).toEqual([]);
    await press(page, 'Autoplay');
    await expect(guide(page)).toContainText('2 of 2 slots free again', {
      timeout: 140_000,
    });
    await expect(strip(page, 'Order')).toHaveText('Delivered');
    await offered(page, 'Place another order');
    // An answer is in sight without scrolling the sheet.
    await sheet.tap();
    await role(page, 'Support');
    await page.getByRole('button', { name: 'Where is my order?' }).tap();
    await expect(page.locator('.answer')).toBeInViewport({ ratio: 1 });
    await expect(page.locator('.answer-source')).toBeVisible();
  });
});
