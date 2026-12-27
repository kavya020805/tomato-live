import {
  expect,
  expectAccessible,
  fact,
  offered,
  press,
  role,
  startDemo,
  test,
} from './support.ts';

/** Runs only against `pnpm local:assisted`. See playwright.live.config.ts. */
test('assists two questions, then says that rules answer', async ({ page }) => {
  await startDemo(page);
  await press(page, 'Place order');
  await press(page, /^Pay/);
  await offered(page, 'Accept order');
  await role(page, 'Support');
  await expect(page.getByText(/may read up to 2 questions/)).toBeVisible();

  const latest = page.getByRole('list', { name: 'Answers' }).locator('li');
  const ask = async (question: string, label: string, evidence: string) => {
    const before = await latest.count();
    await page.getByRole('button', { name: question }).click();
    await expect(latest).toHaveCount(before + 1);
    await expect(latest.first()).toContainText(label);
    await expect(latest.first()).toContainText(evidence);
  };
  await ask('Where is my order?', 'AI-assisted', 'Checked order status');
  await ask('Why is my order delayed?', 'AI-assisted', 'delay check');
  await expectAccessible(page, 'assisted');
  for (const question of [
    'How much longer will delivery take?',
    'Has my rider collected the order?',
    'Is a rider assigned?',
  ])
    await ask(question, 'Verified rules', 'Checked');
  // Nobody has to know how the answer was made to go on with the order.
  await offered(page, 'Accept order');
  await page.getByRole('link', { name: 'Operations' }).click();
  await page.getByRole('button', { name: 'System' }).click();
  await expect(fact(page, 'Demo support answers')).toHaveText(
    'Up to 2 AI-assisted',
  );
});
