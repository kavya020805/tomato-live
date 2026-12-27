import { AxeBuilder } from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, mapPanel, test } from './support.ts';

/** The page alone. Only the status of the demonstration is answered. */
async function openOperations(page: Page) {
  const requests: string[] = [];
  page.on('request', (sent) => {
    const { pathname } = new URL(sent.url());
    if (/^\/(api|docs|health|ready)/.test(pathname)) requests.push(pathname);
  });
  await page.route('**/api/demo', (route) =>
    route.fulfill({
      json: {
        enabled: false,
        session_seconds: null,
        max_orders: 0,
        features: { batching: false, surge: false, support_ai: false },
        support_ai_questions: 0,
      },
    }),
  );
  await page.goto('/operations');
  await expect(
    page.getByText('Live operations — authorized administrator only.'),
  ).toBeVisible();
  return requests;
}
const figure = (page: Page, name: string) =>
  page
    .getByRole('region', { name: 'Sample demand, not live' })
    .locator('.metric', { hasText: name })
    .locator('.metric-value');
const expectAccessible = async (page: Page, view: string) => {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    violations.map(({ id, nodes }) => [id, nodes.map((n) => n.html)]),
    view,
  ).toEqual([]);
};

test('previews operations from the page alone and never as live', async ({
  page,
}) => {
  const requests = await openOperations(page);
  await expectAccessible(page, 'sign-in');
  const explore = page.getByRole('button', {
    name: 'Explore sample operations',
  });
  requests.length = 0;
  await explore.focus();
  await page.keyboard.press('Enter');

  const lead = page.getByRole('heading', {
    name: 'Sample operations Not live',
  });
  await expect(lead).toBeFocused();
  await expect(
    page.getByText(
      'Sample operations — recorded or synthetic read-only preview.',
    ),
  ).toBeVisible();
  await expect(mapPanel(page)).toContainText('Not live, and not from this');
  await expect(page.getByText('Current demand')).toHaveCount(0);
  await expect(figure(page, 'Waiting orders')).toHaveText('11');
  await expect(figure(page, 'Highest pressure')).toHaveText('Critical');
  const zones = page.getByRole('list', { name: 'Zones' });
  await expect(zones.getByRole('listitem')).toHaveCount(4);
  await zones.getByRole('button').first().click();
  await expect(zones).toContainText('5.00 orders per slot');
  await expect(mapPanel(page)).toHaveAttribute('data-zones', '4');
  await expectAccessible(page, 'demand');

  await page.getByRole('button', { name: 'Delays' }).click();
  await expect(lead).toBeVisible();
  await expect(page.getByRole('list', { name: 'Open orders' })).toContainText(
    'SIM-0001',
  );
  await expectAccessible(page, 'delays');
  await page.getByRole('button', { name: 'Fleet' }).click();
  await expect(lead).toBeVisible();
  for (const name of ['Active deliveries', 'Rider availability'])
    await expect(page.getByRole('heading', { name })).toBeVisible();
  await expect(
    page.getByRole('list', { name: 'Recommendations' }),
  ).toContainText(/Review offer rotation.*Check location connectivity/);
  await expectAccessible(page, 'fleet');

  // Nothing to sign in with, nothing to send and nothing kept.
  await expect(page.locator('form, input[type=password]')).toHaveCount(0);
  expect(requests).toEqual([]);
  expect(
    await page.evaluate(() => [localStorage.length, sessionStorage.length]),
  ).toEqual([0, 0]);

  await page.getByRole('button', { name: 'Back to operator sign-in' }).click();
  await expect(explore).toBeFocused();
  await expect(lead).toHaveCount(0);
  await expect(mapPanel(page)).toHaveAttribute('data-zones', '0');
  await page.getByRole('button', { name: 'Operator sign-in' }).click();
  await expect(page.getByLabel('Password')).toBeVisible();
});

for (const [width, height] of [
  [1920, 1080],
  [1366, 768],
  [768, 1024],
  [390, 844],
  [360, 800],
] as const)
  test(`shows the sample at ${width} by ${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openOperations(page);
    const explore = page.getByRole('button', {
      name: 'Explore sample operations',
    });
    await explore.scrollIntoViewIfNeeded();
    await explore.click();
    // Whatever else fits, the word that says it is a sample is always there.
    await expect(
      mapPanel(page).getByText('Sample', { exact: true }),
    ).toBeInViewport({ ratio: 1 });
    await expect(
      page.getByRole('button', { name: 'Back to operator sign-in' }),
    ).toBeInViewport({ ratio: 1 });
    for (const name of ['Demand', 'Delays', 'Fleet']) {
      await page
        .getByRole('group', { name: 'Section' })
        .getByRole('button', { name })
        .click();
      expect(
        await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
      ).toBeLessThanOrEqual(0);
    }
  });
