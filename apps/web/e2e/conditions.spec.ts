import { AxeBuilder } from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import {
  expect,
  findColor,
  inspector,
  mapPanel,
  metric,
  openPaused,
  positionOf,
  recording,
  seek,
  serveTiles,
  test,
} from './support.ts';

const overflow = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);

for (const [width, height] of [
  [1920, 1080],
  [1366, 768],
  [1024, 768],
  [768, 1024],
  [390, 844],
  [360, 800],
] as const)
  test(`fits ${width} by ${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openPaused(page);
    await seek(page, 96_000);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await seek(page, recording.clock.duration_ms);
    expect(await overflow(page)).toBeLessThanOrEqual(0);
    await seek(page, 96_000);
    const map = (await mapPanel(page).boundingBox())!;
    expect(map.width * map.height).toBeGreaterThan(width * height * 0.4);
    for (const name of ['Play', 'Restart from the beginning', 'Run results'])
      await expect(
        page.getByRole('button', { name, exact: true }),
      ).toBeInViewport({ ratio: 1 });
    // Nothing in the metrics may be cut off.
    const cut = await page
      .locator('.metric dt:visible, .metric-detail:visible')
      .evaluateAll((all) =>
        all
          .filter((e) => e.scrollWidth > e.clientWidth)
          .map((e) => e.textContent),
      );
    expect(cut).toEqual([]);
  });

test.describe('phone', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });

  test('uses a sheet for the inspector', async ({ page }) => {
    await openPaused(page);
    await seek(page, 96_000);
    const search = inspector(page).getByRole('textbox');
    await expect(search).toBeHidden();
    await page.getByRole('button', { name: 'Orders and riders' }).tap();
    await expect(search).toBeInViewport({ ratio: 1 });
    await inspector(page).getByRole('button', { name: /^O001/ }).tap();
    await expect(mapPanel(page)).toHaveAttribute('data-focus-rider', /^R/);
    await page.getByRole('button', { name: 'Details', exact: true }).tap();
    await expect(
      page.getByRole('button', { name: 'Details of O001' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'All metrics' }).tap();
    await expect(metric(page, 'Dispatch pressure')).toBeVisible();
    expect(await overflow(page)).toBeLessThanOrEqual(0);
  });

  test('has thumb-sized controls', async ({ page }) => {
    await openPaused(page);
    const small = await page
      .locator('.dock button:visible, .topbar button, .sheet-handle')
      .evaluateAll((all) =>
        all
          .map((e) => e.getBoundingClientRect())
          .filter((box) => box.width < 44 || box.height < 44),
      );
    expect(small).toEqual([]);
  });
});

test.describe('reduced motion', () => {
  test.use({ contextOptions: { reducedMotion: 'reduce' } });

  test('waits for the user and stays usable', async ({ page }) => {
    await page.goto('/');
    const play = page.getByRole('button', { name: 'Play', exact: true });
    await expect(play).toBeVisible();
    const start = await positionOf(page);
    await page.waitForTimeout(500);
    expect(await positionOf(page)).toBe(start);
    await play.click();
    await expect.poll(() => positionOf(page)).toBeGreaterThan(start + 5000);
  });
});

test.describe('without the tile server', () => {
  test.use({ tiles: 'refused' });

  test('keeps a real map and recovers on request', async ({
    page,
    problems,
  }) => {
    await openPaused(page);
    await expect(mapPanel(page)).toHaveAttribute('data-status', 'offline');
    await expect(page.getByText('Showing the built-in map')).toBeVisible();
    await expect(page.getByText('© OpenStreetMap contributors')).toBeVisible();
    await seek(page, 96_000);
    // Main roads of the bundled extract and the riders on top of them.
    for (const color of ['#2d3642', '#ff4d40'])
      await expect
        .poll(async () => (await findColor(page, color)).count)
        .toBeGreaterThan(60);
    // The browser itself reports the refused request.
    expect(problems.every((text) => text.includes('ERR_FAILED'))).toBe(true);
    problems.length = 0;
    await serveTiles(page, 'online');
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(mapPanel(page)).toHaveAttribute('data-status', 'online');
  });
});

test.describe('with failing tiles', () => {
  test.use({ tiles: 'broken' });

  test('goes back to the built-in map', async ({ page, problems }) => {
    await openPaused(page);
    await expect(mapPanel(page)).toHaveAttribute('data-status', 'offline');
    expect(problems.every((text) => text.includes('500'))).toBe(true);
    problems.length = 0;
  });
});

test('explains a missing WebGL and keeps the inspector', async ({ page }) => {
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (
      this: HTMLCanvasElement,
      ...args: Parameters<typeof original>
    ) {
      return args[0].startsWith('webgl') ? null : original.apply(this, args);
    } as typeof original;
  });
  await page.goto('/');
  await expect(page.getByText('The map needs WebGL')).toBeVisible();
  await page.getByRole('button', { name: 'Jump to first batch' }).click();
  await expect(inspector(page).getByText('Recommended sequence')).toBeVisible();
});

test.describe('bad recordings', () => {
  const cases = [
    {
      name: 'an unknown version',
      body: JSON.stringify({ ...recording, schema_version: 9 }),
      message: /needs a different client/,
    },
    {
      name: 'a damaged file',
      body: JSON.stringify({ ...recording, metrics: {} }),
      message: /is damaged/,
    },
    {
      name: 'an empty recording',
      body: JSON.stringify({ ...recording, events: [] }),
      message: /is empty/,
    },
    { name: 'no JSON at all', body: '<html>', message: /could not be read/ },
  ];
  for (const { name, body, message } of cases)
    test(`reports ${name} instead of inventing data`, async ({ page }) => {
      await page.route('**/assets/demo-*.json', (route) =>
        route.fulfill({ body, contentType: 'application/json' }),
      );
      await page.goto('/');
      await expect(page.getByRole('alert')).toContainText(message);
      await page.unroute('**/assets/demo-*.json');
      await page.getByRole('button', { name: 'Try again' }).click();
      await expect(mapPanel(page)).toBeVisible();
    });
});

const expectAccessible = async (page: Page, view: string) => {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    violations.map(({ id, nodes }) => [id, nodes.map((n) => n.html)]),
    view,
  ).toEqual([]);
};

test('has no detectable accessibility problem in the lists', async ({
  page,
}) => {
  await openPaused(page);
  await seek(page, 150_000);
  await expectAccessible(page, 'Orders');
  for (const tab of ['Riders', 'Shared', 'Activity']) {
    await inspector(page)
      .getByRole('button', { name: new RegExp(`^${tab}`) })
      .click();
    await expectAccessible(page, tab);
  }
});

test('has no detectable accessibility problem in the details', async ({
  page,
}) => {
  await openPaused(page);
  await seek(page, 150_000);
  const panel = inspector(page);
  await panel.getByRole('button', { name: /^O001/ }).click();
  await expectAccessible(page, 'order');
  await panel.getByRole('button', { name: 'View route' }).click();
  await expectAccessible(page, 'shared delivery');
  await panel.getByRole('button', { name: /^R\d+$/ }).click();
  await expectAccessible(page, 'rider');
  await page.getByRole('button', { name: 'Run results' }).click();
  await expectAccessible(page, 'results');
});
