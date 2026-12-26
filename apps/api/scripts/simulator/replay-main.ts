import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import {
  buildReplay,
  formatReplay,
  replaySchema,
  ReplayError,
  validateReplay,
  type RunFiles,
} from './replay.ts';
import { assertRunId, UnsafeTarget } from './safety.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const usage = `Usage: pnpm simulator:replay --run <run-id> [--reports <dir>] [--output <file>]
       pnpm simulator:replay --check <file>
  --run <run-id>     Export one passed run from the report directory
  --reports <dir>    Report directory (default .tools/simulator)
  --output <file>    Default docs/replay/demo.json. The schema is written beside it
  --check <file>     Validate an existing replay`;

function main() {
  const { values } = parseArgs({
    options: {
      run: { type: 'string' },
      reports: { type: 'string', default: '.tools/simulator' },
      output: { type: 'string', default: 'docs/replay/demo.json' },
      check: { type: 'string' },
    },
  });
  if (values.check) {
    const replay = validateReplay(
      JSON.parse(readFileSync(resolve(root, values.check), 'utf8')),
    );
    console.log(`Valid replay with ${replay.events.length} events`);
    return;
  }
  if (!values.run) {
    console.log(usage);
    process.exitCode = 2;
    return;
  }
  const directory = join(
    resolve(root, values.reports),
    assertRunId(values.run),
  );
  const read = (name: string) => readFileSync(join(directory, name), 'utf8');
  const files: RunFiles = {
    run: JSON.parse(read('run.json')),
    metrics: JSON.parse(read('metrics.json')),
    violations: JSON.parse(read('reconciliation.json')).violations,
    timeline: read('timeline.ndjson')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line)),
  };
  const text = formatReplay(buildReplay(files));
  // The file on disk must satisfy the same checks as the object in memory.
  const replay = validateReplay(JSON.parse(text));
  const output = resolve(root, values.output);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, text);
  writeFileSync(
    join(dirname(output), 'schema.json'),
    JSON.stringify(replaySchema, null, 2) + '\n',
  );
  const kib = (bytes: number) => (bytes / 1024).toFixed(0) + ' KiB';
  console.log(
    `Exported ${replay.events.length} events, ${kib(Buffer.byteLength(text))}, ${kib(gzipSync(text).length)} compressed: ${output}`,
  );
}

try {
  main();
} catch (error) {
  const known = error instanceof ReplayError || error instanceof UnsafeTarget;
  console.error(
    known ? error.message : 'The replay could not be read or written.',
  );
  process.exitCode = 1;
}
