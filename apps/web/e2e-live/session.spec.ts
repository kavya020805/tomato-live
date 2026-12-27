import {
  bearer,
  expect,
  expectAccessible,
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

const sizes = [
  [1920, 1080],
  [1440, 900],
  [1366, 768],
  [1024, 768],
  [768, 1024],
  [390, 844],
  [360, 800],
] as const;

test('survives a reload, a full support limit and every screen', async ({
  page,
  problems,
}) => {
  await startDemo(page);
  await press(page, 'Place order');
  await press(page, /^Pay/);
  await offered(page, 'Accept order');

  await page.reload();
  await offered(page, 'Accept order');
  await expect(strip(page, 'Payment')).toHaveText('Settled');
  await expect(strip(page, 'Live tracking')).toHaveText('Connected');

  for (const name of ['Customer', 'Restaurant', 'Rider', 'Support', 'Log']) {
    await role(page, name);
    await expectAccessible(page, name);
  }
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      ),
      `${width} by ${height}`,
    ).toBeLessThanOrEqual(0);
    await expect(
      guide(page).getByRole('button', { name: 'Accept order' }),
    ).toBeInViewport({ ratio: 1 });
    const cut = await page
      .locator('.live-strip dt:visible, .live-strip dd:visible')
      .evaluateAll((all) =>
        all
          .filter((e) => e.scrollWidth > e.clientWidth)
          .map((e) => e.textContent),
      );
    expect(cut, `${width} by ${height}`).toEqual([]);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // The view of the same session in Operations, without any operator.
  await page.getByRole('link', { name: 'Operations' }).click();
  await expect(
    page.getByRole('heading', { name: 'Your demonstration' }),
  ).toBeVisible();
  await expect(strip(page, 'Free rider slots')).toHaveText('0');
  await page.getByRole('button', { name: 'System' }).click();
  await expect(fact(page, 'Database')).toHaveText('Ready');
  await expect(fact(page, 'Demo support answers')).toHaveText('Fixed rules');
  await page.getByRole('link', { name: 'Live demo' }).click();
  await offered(page, 'Accept order');

  await role(page, 'Support');
  const ask = page.getByRole('button', { name: 'Where is my order?' });
  // This stack has no model, so one fixture stands in for an assisted answer.
  await page.route('**/api/support/ask', async (route) => {
    const response = await route.fetch();
    const answer = (await response.json()) as object;
    await route.fulfill({ json: { ...answer, mode: 'AI_ASSISTED' } });
  });
  await ask.click();
  const answers = page.getByRole('list', { name: 'Answers' });
  await expect(answers).toContainText('AI-assisted');
  await page.unroute('**/api/support/ask');
  await ask.click();
  await expect(answers).toContainText('Verified rules');
  const limited = page.locator('.detail').getByRole('alert');
  for (let i = 0; i < 14 && !(await limited.isVisible()); i += 1) {
    await expect(ask).toBeEnabled();
    await ask.click();
    await expect(ask).toBeEnabled();
  }
  await expect(limited).toContainText(/\d+ seconds/);
  // The browser itself reports the refused request.
  expect(problems.every((text) => text.includes('429'))).toBe(true);
  problems.length = 0;

  await role(page, 'Log');
  await page.getByRole('button', { name: 'End demonstration' }).click();
  await offered(page, 'Start live demo');
  expect(await sessionOf(page)).toBeNull();
});

test('ends clearly when the session is over', async ({
  page,
  request,
  problems,
}) => {
  await startDemo(page);
  await press(page, 'Place order');
  await offered(page, /^Pay/);
  const session = (await sessionOf(page))!;
  await request.post('/api/demo/end', {
    headers: bearer(session.customer.token),
  });
  // The page notices by itself and keeps no token that no longer works.
  await expect(guide(page)).toContainText('The demonstration is over');
  await offered(page, 'Start live demo');
  expect(await sessionOf(page)).toBeNull();
  expect(problems.every((text) => text.includes('401'))).toBe(true);
  problems.length = 0;
});

test('says so when the server has the demo switched off', async ({ page }) => {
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
  await page.goto('/demo');
  await expect(guide(page)).toContainText('switched off');
  await expect(guide(page).getByRole('button')).toHaveCount(0);
  await expectAccessible(page, 'disabled');
});

test('explains an unreachable server and recovers', async ({
  page,
  problems,
}) => {
  await page.route('**/api/demo', (route) => route.abort());
  await page.goto('/demo');
  await expect(guide(page)).toContainText('cannot be reached');
  await page.unroute('**/api/demo');
  await press(page, 'Try again');
  await offered(page, 'Start live demo');
  expect(problems.every((text) => text.includes('ERR_FAILED'))).toBe(true);
  problems.length = 0;
});

test('is accessible before anything starts', async ({ page }) => {
  await openDemo(page);
  await expectAccessible(page, 'welcome');
});
