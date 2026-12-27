import { readFileSync } from 'node:fs';
import { AxeBuilder } from '@axe-core/playwright';
import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { test as base, expect } from '../e2e/support.ts';
import type { DemoSession } from '../src/api/types.ts';

export { expect };

/** Ends whatever a test started, so its rider is free for nobody else. */
export const test = base.extend<{ cleanUp: void }>({
  cleanUp: [
    async ({ page, request }, use) => {
      await use();
      const session = await sessionOf(page);
      if (session) await endSession(request, session);
    },
    { auto: true },
  ],
});

export const bearer = (token: string) => ({
  authorization: `Bearer ${token}`,
});

export const endSession = (request: APIRequestContext, session: DemoSession) =>
  request.post('/api/demo/end', { headers: bearer(session.customer.token) });

export async function sessionOf(page: Page): Promise<DemoSession | null> {
  const saved = await page
    .evaluate(() => sessionStorage.getItem('tomato-live.demo'))
    .catch(() => null);
  return saved ? (JSON.parse(saved) as { session: DemoSession }).session : null;
}

/** Creates a session without a page, waiting as long as the limit asks. */
export async function createSession(
  request: APIRequestContext,
): Promise<DemoSession> {
  for (;;) {
    const response = await request.post('/api/demo/sessions');
    if (response.status() === 429) {
      const seconds = Number(response.headers()['retry-after']);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      continue;
    }
    expect(response.status()).toBe(201);
    return (await response.json()) as DemoSession;
  }
}

export const guide = (page: Page) =>
  page.getByRole('region', { name: 'Guide' });
export const press = (page: Page, name: string | RegExp) =>
  guide(page).getByRole('button', { name }).click();
/** The guide offers a step only once the server confirmed the one before. */
export const offered = (page: Page, name: string | RegExp, timeout = 15_000) =>
  expect(guide(page).getByRole('button', { name })).toBeEnabled({ timeout });
export const role = (page: Page, name: string) =>
  page
    .getByRole('group', { name: 'Role' })
    .getByRole('button', { name })
    .click();
export const fact = (page: Page, name: string): Locator =>
  page
    .locator('.facts > div')
    .filter({ has: page.locator('dt', { hasText: new RegExp(`^${name}$`) }) })
    .locator('dd');
export const strip = (page: Page, name: string): Locator =>
  page
    .locator('.live-strip .metric', { hasText: name })
    .locator('.metric-value');

export async function openDemo(page: Page) {
  await page.goto('/demo');
  await offered(page, 'Start live demo');
}

/** Starts through the page, also when other tests just used up the limit. */
export async function startDemo(page: Page) {
  await openDemo(page);
  await expect(async () => {
    await press(page, 'Start live demo');
    await offered(page, 'Place order', 4000);
  }).toPass({ timeout: 60_000, intervals: [10_000] });
}

export async function expectAccessible(page: Page, view: string) {
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();
  expect(
    violations.map(({ id, nodes }) => [id, nodes.map((n) => n.html)]),
    view,
  ).toEqual([]);
}

/** A generated secret of the local stack, from its ignored file. */
export function stackSecret(name: string): string {
  const file = new URL('../../../.tools/local/stack.env', import.meta.url);
  const line = readFileSync(file, 'utf8')
    .split('\n')
    .find((entry) => entry.startsWith(`${name}=`));
  if (!line) throw new Error('Start the local stack first: pnpm local:up');
  return line.slice(name.length + 1).trim();
}
