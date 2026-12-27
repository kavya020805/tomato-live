import { execFileSync } from 'node:child_process';
import {
  expect,
  guide,
  offered,
  press,
  startDemo,
  strip,
  test,
} from './support.ts';

test('reconnects after the proxy restarts and misses nothing', async ({
  page,
  problems,
}) => {
  await startDemo(page);
  await press(page, 'Place order');
  await press(page, /^Pay/);
  await offered(page, 'Accept order');
  await expect(strip(page, 'Live tracking')).toHaveText('Connected');
  const resumed = page.waitForRequest(
    (sent) =>
      sent.url().endsWith('/track') && Boolean(sent.headers()['last-event-id']),
  );
  const stack = process.env['COMPOSE_PROJECT_NAME'] ?? 'tomato-live-local';
  execFileSync('docker', ['restart', '-t', '0', `${stack}-web-1`]);
  await resumed;
  await expect(strip(page, 'Live tracking')).toHaveText('Connected', {
    timeout: 30_000,
  });
  await press(page, 'Accept order');
  await press(page, 'Mark ready');
  await offered(page, 'Go online');
  await expect(guide(page)).toHaveAttribute('data-problem', 'false');
  // The browser itself reports the interrupted requests.
  expect(
    problems.every((text) => /net::ERR_|50[234]/.test(text)),
    problems.join('\n'),
  ).toBe(true);
  problems.length = 0;
});
