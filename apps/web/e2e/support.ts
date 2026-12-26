import { readFileSync } from 'node:fs';
import { test as base, expect, type Page } from '@playwright/test';
import type { ReplayDocument } from '../src/replay/types.ts';

export { expect };

export const recording = JSON.parse(
  readFileSync(
    new URL('../../../docs/replay/demo.json', import.meta.url),
    'utf8',
  ),
) as ReplayDocument;

const tileHost = 'https://tiles.openfreemap.org/**';
const tileDescription = {
  tiles: ['https://tiles.openfreemap.org/planet/test/{z}/{x}/{y}.pbf'],
  maxzoom: 14,
  attribution: 'OpenFreeMap © OpenMapTiles Data from OpenStreetMap',
};

export type Tiles = 'online' | 'refused' | 'broken';

/** Tests never load the public tile server. They answer in its place. */
export async function serveTiles(page: Page, tiles: Tiles) {
  await page.unroute(tileHost);
  await page.route(tileHost, (route) => {
    if (tiles === 'refused') return route.abort();
    if (route.request().url().endsWith('/planet'))
      return route.fulfill({ json: tileDescription });
    return route.fulfill(
      tiles === 'online'
        ? { status: 200, body: '' }
        : { status: 500, body: 'unavailable' },
    );
  });
}

type Fixtures = { tiles: Tiles; problems: string[] };

/** Every test fails on an unexpected console error or page error. */
export const test = base.extend<Fixtures>({
  tiles: ['online', { option: true }],
  problems: [
    async ({ page, tiles }, use) => {
      const problems: string[] = [];
      page.on('pageerror', (error) => problems.push(String(error)));
      page.on('console', (message) => {
        if (message.type() === 'error') problems.push(message.text());
      });
      await serveTiles(page, tiles);
      await use(problems);
      expect(problems).toEqual([]);
    },
    { auto: true },
  ],
});

export const mapPanel = (page: Page) => page.locator('.map-panel');
export const inspector = (page: Page) =>
  page.getByRole('complementary', { name: 'Inspector' });
export const scrubber = (page: Page) =>
  page.getByRole('slider', { name: 'Position in the recording' });

/** Opens the page with the map ready and playback paused. */
export async function openPaused(page: Page) {
  await page.goto('/');
  await expect(mapPanel(page)).toHaveAttribute(
    'data-status',
    /online|offline/,
    { timeout: 30_000 },
  );
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  if (await pause.isVisible()) await pause.click();
  await expect(
    page.getByRole('button', { name: 'Play', exact: true }),
  ).toBeVisible();
}

export async function seek(page: Page, ms: number) {
  await scrubber(page).fill(String(ms));
}

export const positionOf = (page: Page) =>
  scrubber(page).evaluate((input: HTMLInputElement) => input.valueAsNumber);

/** The value of one figure in the metrics strip. */
export const metric = (page: Page, name: string) =>
  page
    .getByRole('region', { name: 'At this moment in the recording' })
    .locator('.metric', { hasText: name })
    .locator('.metric-value');

/** Finds the middle of a marker by its colour in what was really drawn. */
export async function findColor(page: Page, hex: string) {
  const box = (await mapPanel(page).boundingBox())!;
  const image = await page.screenshot({ clip: box });
  return page.evaluate(
    async ({ data, hex: wanted, box: area }) => {
      const picture = await createImageBitmap(
        await (await fetch(`data:image/png;base64,${data}`)).blob(),
      );
      const canvas = new OffscreenCanvas(picture.width, picture.height);
      const context = canvas.getContext('2d')!;
      context.drawImage(picture, 0, 0);
      const { data: pixels, width } = context.getImageData(
        0,
        0,
        picture.width,
        picture.height,
      );
      const target = [1, 3, 5].map((i) => parseInt(wanted.slice(i, i + 2), 16));
      const matches = (x: number, y: number) =>
        target.every(
          (value, channel) =>
            Math.abs(pixels[(y * width + x) * 4 + channel]! - value) < 28,
        );
      const scale = area.width / width;
      let count = 0;
      let first: { x: number; y: number } | null = null;
      // The map key repeats the colours, so its corner is left out.
      for (let y = 0; y < picture.height; y += 1)
        for (let x = 0; x < width; x += 1)
          if (!(x * scale < 220 && y * scale > area.height - 250))
            if (matches(x, y)) {
              count += 1;
              first ??= {
                x: area.x + x * scale,
                y: area.y + (y + 3) * scale,
              };
            }
      return { count, first };
    },
    { data: image.toString('base64'), hex, box },
  );
}
