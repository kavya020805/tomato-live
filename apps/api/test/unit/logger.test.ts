import { expect, it } from 'vitest';
import { createLogger } from '../../src/logger.ts';

it('names driver limits and database codes without printing any message', () => {
  const lines: string[] = [];
  const log = createLogger('info', { write: (line) => lines.push(line) });
  const failures = [
    new Error('timeout exceeded when trying to connect'),
    new Error('Query read timeout'),
    Object.assign(new Error('private detail'), { code: '57014' }),
    Object.assign(new Error('private detail'), { code: 'not a code' }),
    new Error('private detail'),
    'private detail',
  ];
  for (const err of failures) log.error({ err }, 'Request failed');
  expect(
    lines.map((line) => (JSON.parse(line) as { err: unknown }).err),
  ).toEqual([
    { code: 'POOL_ACQUIRE_TIMEOUT' },
    { code: 'QUERY_READ_TIMEOUT' },
    { code: '57014' },
    { code: 'UNCLASSIFIED' },
    { code: 'UNCLASSIFIED' },
    { code: 'UNCLASSIFIED' },
  ]);
  expect(lines.join('')).not.toContain('private');
});
