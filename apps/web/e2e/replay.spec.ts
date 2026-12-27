import {
  expect,
  findColor,
  inspector,
  mapPanel,
  metric,
  openPaused,
  positionOf,
  recording,
  scrubber,
  seek,
  test,
} from './support.ts';

const { duration_ms: duration } = recording.clock;
const firstRoute = recording.events.find(
  (event) => event.type === 'route_confirmed',
)!;
const countAt = (type: string, time: number) =>
  recording.events.filter((e) => e.type === type && e.t_ms <= time).length;

test('starts playing a clearly labelled recording', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByText('Recorded simulation')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  const start = await positionOf(page);
  expect(start).toBeGreaterThanOrEqual(
    Math.floor(firstRoute.t_ms / 1000) * 1000,
  );
  await expect.poll(() => positionOf(page)).toBeGreaterThan(start + 3000);
  // Nothing on the screen may call the recording live. The word belongs to the
  // name and to the link that leads to the other view.
  await expect(
    page.getByText(/\blive\b/i).filter({ visible: true }),
  ).toHaveText(['Tomato Live', 'Live demo']);
  await expect(page.getByRole('link', { name: 'Simulation' })).toHaveAttribute(
    'aria-current',
    'page',
  );
});

test('draws riders, restaurants and customers on the map', async ({ page }) => {
  await openPaused(page);
  await expect(page.locator('.maplibregl-canvas')).toBeVisible();
  await seek(page, 96_000);
  for (const color of ['#ff4d40', '#f4b860', '#6fa8ff'])
    await expect
      .poll(async () => (await findColor(page, color)).count)
      .toBeGreaterThan(60);
  await expect(page.getByText('OpenStreetMap')).toBeVisible();
});

test('pauses, resumes and changes speed', async ({ page }) => {
  await openPaused(page);
  const paused = await positionOf(page);
  await page.waitForTimeout(400);
  expect(await positionOf(page)).toBe(paused);
  await page.getByRole('radio', { name: '32×' }).check({ force: true });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(() => positionOf(page)).toBeGreaterThan(paused + 20_000);
  await page.getByRole('button', { name: 'Pause' }).click();
  await expect(page.getByRole('radio', { name: '32×' })).toBeChecked();
});

test('shows the recorded counts at any position, in both directions', async ({
  page,
}) => {
  await openPaused(page);
  for (const time of [200_000, 30_000, 450_000, 200_000]) {
    await seek(page, time);
    const delivered = countAt('order_delivered', time);
    await expect(metric(page, 'Delivered')).toHaveText(String(delivered));
    await expect(metric(page, 'Active orders')).toHaveText(
      String(countAt('order_created', time) - delivered),
    );
  }
});

test('opens a rider from the map and follows its order', async ({ page }) => {
  await openPaused(page);
  await seek(page, 150_000);
  let rider: { x: number; y: number } | null = null;
  await expect
    .poll(async () => (rider = (await findColor(page, '#ff4d40')).first))
    .not.toBeNull();
  await page.mouse.click(rider!.x, rider!.y);
  await expect(mapPanel(page)).toHaveAttribute('data-focus-rider', /^R\d+$/);
  const alias = await mapPanel(page).getAttribute('data-focus-rider');
  const panel = inspector(page);
  await expect(panel.getByRole('heading', { level: 2 })).toContainText(alias!);
  await expect(panel.getByText(/of 2 slots in use/)).toBeVisible();
  const order = panel.getByRole('button', { name: /^O\d+$/ }).first();
  const orderAlias = await order.innerText();
  await order.click();
  await expect(panel.getByRole('heading', { level: 2 })).toContainText(
    orderAlias,
  );
  await panel.getByRole('button', { name: alias!, exact: true }).click();
  await expect(panel.getByRole('heading', { level: 2 })).toContainText(alias!);
});

test('selects an order, updates the map and explains the estimate', async ({
  page,
}) => {
  await openPaused(page);
  await seek(page, 75_000);
  const panel = inspector(page);
  await panel.getByRole('button', { name: /^O015/ }).click();
  await expect(mapPanel(page)).toHaveAttribute('data-focus-stops', '2');
  await expect(panel.getByText('Recorded estimate')).toBeVisible();
  await expect(
    panel.getByText(/simulated riders moved 4× faster/),
  ).toBeVisible();
  await expect(panel.getByText(/Confirmed at/)).toBeVisible();
  await panel.getByRole('button', { name: /Order placed/ }).click();
  await expect(panel.getByText('None yet')).toBeVisible();
  await page.getByRole('button', { name: 'Clear selection' }).click();
  await expect(mapPanel(page)).toHaveAttribute('data-focus-stops', '0');
});

test('searches and filters', async ({ page }) => {
  await openPaused(page);
  await seek(page, 96_000);
  const panel = inspector(page);
  const orders = panel.getByRole('list', { name: 'Orders' });
  const filter = panel.getByRole('button', { name: /^\d+ ?Waiting$/ });
  const waiting = await metric(page, 'Waiting for rider').innerText();
  await filter.click();
  await expect(filter).toHaveAttribute('aria-pressed', 'true');
  await expect(orders.getByRole('listitem')).toHaveCount(Number(waiting));
  await expect(orders.getByText('Waiting for rider')).toHaveCount(
    Number(waiting),
  );
  const search = panel.getByRole('textbox');
  await search.fill('r009');
  await expect(panel.getByRole('list', { name: 'Riders' })).toContainText(
    'R009',
  );
  await search.fill('O99');
  await expect(panel.getByText('No order placed so far')).toBeVisible();
  await search.press('Escape');
  await expect(search).toHaveValue('');
});

test('explains a confirmed batch and drops completed stops', async ({
  page,
}) => {
  await openPaused(page);
  await page.getByRole('button', { name: 'Jump to first batch' }).click();
  const panel = inspector(page);
  const stops = panel.getByRole('listitem');
  await expect(mapPanel(page)).toHaveAttribute(
    'data-focus-rider',
    'rider' in firstRoute ? firstRoute.rider : '',
  );
  await expect(mapPanel(page)).toHaveAttribute('data-focus-stops', '4');
  await expect(stops).toHaveCount(4);
  await expect(panel.getByText(/first, then delivers/)).toBeVisible();
  await seek(page, 60_000);
  await expect(mapPanel(page)).toHaveAttribute('data-focus-stops', '2');
  await expect(stops).toHaveCount(4);
  await seek(page, 160_000);
  await expect(mapPanel(page)).toHaveAttribute('data-focus-stops', '0');
  await expect(
    panel.getByText('The recorded times follow this sequence.'),
  ).toBeVisible();
  await seek(page, 5000);
  await expect(panel.getByText('has not been confirmed yet')).toBeVisible();
});

test('restarts from an empty state', async ({ page }) => {
  await openPaused(page);
  await page.getByRole('button', { name: 'Jump to first batch' }).click();
  await page
    .getByRole('button', { name: 'Restart from the beginning' })
    .click();
  expect(await positionOf(page)).toBe(0);
  await expect(metric(page, 'Active orders')).toHaveText('0');
  await expect(mapPanel(page)).toHaveAttribute('data-focus-rider', '');
  await expect(
    page.getByText('No order has been placed yet at this moment.'),
  ).toBeVisible();
});

test('plays to the end, stops there and can start again', async ({ page }) => {
  await openPaused(page);
  await seek(page, duration - 4000);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  const again = page.getByRole('button', { name: 'Play again' });
  await expect(again).toBeVisible();
  await expect(page.getByText('End of the recording.')).toBeAttached();
  await expect(metric(page, 'Active orders')).toHaveText('0');
  await expect(metric(page, 'Delivered')).toHaveText(
    String(recording.metrics.delivered),
  );
  await again.click();
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  expect(await positionOf(page)).toBeLessThan(60_000);
});

test('keeps the final results apart from the playhead', async ({ page }) => {
  await openPaused(page);
  await seek(page, 60_000);
  await expect(metric(page, 'Delivered')).toHaveText('0');
  await page.getByRole('button', { name: 'Run results' }).click();
  const dialog = page.getByRole('dialog', { name: 'Run results' });
  const { metrics } = recording;
  const row = (name: string) => dialog.locator('.result', { hasText: name });
  await expect(row('Delivered').first()).toContainText(
    `${metrics.delivered} of ${metrics.orders}`,
  );
  await expect(row('Shared deliveries').first()).toContainText(
    String(metrics.confirmed_batches),
  );
  await expect(row('offered to a rider, median')).toContainText(
    `${Math.round(metrics.ready_to_offer_p50_ms)} ms`,
  );
  await expect(row('95th percentile')).toContainText('1 min 56 s');
  await expect(dialog.getByText('not checked continuously')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('works from the keyboard alone', async ({ page }) => {
  await openPaused(page);
  await page.locator('body').click({ position: { x: 700, y: 20 } });
  await page.keyboard.press('Space');
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  await page.keyboard.press('Space');
  await seek(page, 100_000);
  // Both shortcuts still work while the timeline has the focus.
  await page.keyboard.press('Space');
  await expect(page.getByRole('button', { name: 'Pause' })).toBeVisible();
  await page.keyboard.press('Space');
  await seek(page, 100_000);
  await scrubber(page).press('ArrowRight');
  expect(await positionOf(page)).toBe(105_000);
  await scrubber(page).press('PageDown');
  expect(await positionOf(page)).toBe(75_000);
  await scrubber(page).press('End');
  expect(await positionOf(page)).toBe(Math.floor(duration / 1000) * 1000);
  await seek(page, 75_000);

  await page.keyboard.press('/');
  const panel = inspector(page);
  await expect(panel.getByRole('textbox')).toBeFocused();
  await page.keyboard.type('O015');
  const row = panel.getByRole('button', { name: /^O015/ });
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(row).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('heading', { level: 2 })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(row).toBeFocused();
});

test('hides and shows map layers', async ({ page }) => {
  await openPaused(page);
  await seek(page, 96_000);
  const customers = async () => (await findColor(page, '#6fa8ff')).count;
  await expect.poll(customers).toBeGreaterThan(60);
  const before = await customers();
  await page.getByRole('switch', { name: 'Customer' }).uncheck();
  await expect.poll(customers).toBeLessThan(before / 3);
});
