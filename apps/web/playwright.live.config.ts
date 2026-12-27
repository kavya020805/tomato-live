import { defineConfig, devices } from '@playwright/test';

/**
 * Tests of the live views against real services: Nginx, the production API
 * image, the separate worker and PostGIS, all started by `pnpm local:up`.
 */
export default defineConfig({
  testDir: 'e2e-live',
  outputDir: '../../.tools/playwright-live',
  fullyParallel: true,
  forbidOnly: Boolean(process.env['CI']),
  workers: process.env['CI'] ? 3 : 5,
  timeout: 170_000,
  expect: { timeout: 15_000 },
  reporter: process.env['CI'] ? [['github'], ['list']] : 'list',
  use: {
    ...devices['Desktop Chrome'],
    baseURL: process.env['LIVE_URL'] ?? 'http://127.0.0.1:8080',
    viewport: { width: 1440, height: 900 },
    screenshot: 'only-on-failure',
    launchOptions: { args: ['--enable-unsafe-swiftshader'] },
  },
  projects: [
    { name: 'live', testIgnore: /recovery/ },
    // Restarts the proxy, so nothing else may be running.
    { name: 'recovery', testMatch: /recovery/, dependencies: ['live'] },
  ],
});
