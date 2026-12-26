import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  parseCommand,
  SimulatorConfigError,
  usage,
  type SimulatorConfig,
} from './config.ts';
import { exitCode, exitCodes } from './report.ts';
import { simulate } from './run.ts';
import { createRunId, UnsafeTarget } from './safety.ts';
import { cleanup } from './stack.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const print = (message: string) => process.stdout.write(message + '\n');

function revision() {
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  try {
    return {
      revision: git('rev-parse', 'HEAD'),
      dirty: git('status', '--porcelain') !== '',
      api_source_tree: git('rev-parse', 'HEAD:apps/api/src'),
    };
  } catch {
    return { revision: 'unknown', dirty: true, api_source_tree: 'unknown' };
  }
}

function summarize(run: string, config: SimulatorConfig) {
  const { features } = config;
  const on = (value: boolean) => (value ? 'on' : 'off');
  print(`Tomato Live simulator, run ${run}
  profile      ${config.profile}, seed ${config.seed}, layout ${config.layout}
  actors       ${config.riders} riders (capacity ${config.capacity}), ${config.restaurants} restaurants, ${config.customers} customers
  demand       ${config.orders} orders, ${config.arrival} over ${config.arrivalSeconds} s, ${config.preparation} preparation
  features     batching ${on(features.batching)}, surge ${on(features.surge)}, rate limits ${on(features.rateLimits)}
  clocks       ${config.timeScale}x modelled travel, service and cooking. GPS every ${config.gpsSeconds} real seconds
  tracking     ${on(config.tracking)}, support fixtures ${on(config.support)}
  special      ${config.replays} replayed orders, ${config.cancellations} cancellations, deliberate faults ${on(config.faults)}
  target       ${config.apis} API and 1 worker container, local and disposable`);
}

async function main() {
  const command = parseCommand(process.argv.slice(2));
  if (command.kind === 'help') return print(usage);
  if (command.kind === 'cleanup') {
    const removed = await cleanup(command.run);
    return print(`Removed ${removed} resources of run ${command.run}`);
  }
  const { config } = command;
  const run = createRunId();
  summarize(run, config);
  if (command.build) {
    print('Building ' + config.image);
    execFileSync('docker', ['build', '--quiet', '-t', config.image, '.'], {
      cwd: root,
      stdio: ['ignore', 'ignore', 'inherit'],
      windowsHide: true,
    });
  }
  const stop = new AbortController();
  const interrupt = () => {
    if (stop.signal.aborted) return;
    print('Stopping. Writing an incomplete report and removing containers.');
    stop.abort('interrupted');
  };
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const outcome = await simulate({
    run,
    config: { ...config, output: resolve(root, config.output) },
    git: revision(),
    stop,
    log: print,
  });
  const { delivered = 0, cancelled = 0 } = outcome.report.metrics
    .orders as Record<string, number>;
  print(
    `${outcome.failures.length ? 'FAILED' : outcome.status.toUpperCase()}: ${delivered} delivered, ${cancelled} cancelled, ${outcome.report.run.incomplete_orders} remaining`,
  );
  const { checkpoint, demand } = outcome.report.metrics as {
    checkpoint: Record<string, number> | null;
    demand: Record<string, number>;
  };
  if (checkpoint)
    print(
      `At ${checkpoint.at_seconds} s: ${checkpoint.submitted} submitted, ${checkpoint.assigned} assigned, ${checkpoint.delivered} delivered. Last delivery at ${demand.last_delivery_seconds} s`,
    );
  for (const failure of outcome.failures) print('  - ' + failure);
  print('Report: ' + outcome.directory);
  process.exitCode = exitCode(outcome.status, outcome.failures);
}

main().catch((error: unknown) => {
  if (error instanceof SimulatorConfigError || error instanceof UnsafeTarget) {
    process.stderr.write(error.message + '\n');
    process.exitCode = exitCodes.refused;
    return;
  }
  process.stderr.write(
    `Simulator failed: ${error instanceof Error ? error.name : 'unknown'}\n`,
  );
  process.exitCode = exitCodes.failed;
});
