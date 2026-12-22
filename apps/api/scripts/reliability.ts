import { apis, docker, finish, start } from './bench-stack.ts';
import { mixed } from './mixed-workload.ts';
import { operations } from './reliability-http.ts';
import { reconcile } from './reconcile.ts';
import { recover } from './recovery.ts';

const mode = process.argv[2] ?? '51';
if (!['51', '73', 'recovery'].includes(mode) || process.argv.length > 3)
  throw new Error('Use 51, 73 or recovery');
const faults = mode === 'recovery';
const expected = faults ? 1 : 300;
const errors: Record<string, number> = {};
const report: Record<string, unknown> = {
  seed: faults ? null : Number(mode),
  expected,
  operations,
  errors,
};
let stage = 'startup';
try {
  const db = await start(!faults);
  try {
    const begin = performance.now();
    try {
      if (faults) await recover(db, report);
      else await mixed(db, Number(mode), report);
    } catch (err) {
      errors[
        operations.transportFailures
          ? 'transport'
          : operations.unexpectedHttp
            ? 'application'
            : 'scenario'
      ] = 1;
      report.scenarioLine =
        err instanceof Error
          ? err.stack
              ?.split('\n')
              .find((line) => line.includes('/scripts/'))
              ?.split('/scripts/')
              .at(-1)
          : undefined;
    }
    report.elapsedMs = performance.now() - begin;
    if (operations.unexpectedHttp)
      errors.application = operations.unexpectedHttp;
    if (operations.transportFailures)
      errors.transport = operations.transportFailures;
    if (
      !faults &&
      (operations.expectedConflicts !== 30 ||
        operations.intendedRejections !== 30)
    )
      errors.scenario = 1;
    stage = 'reconcile';
    const { counts, violations } = await reconcile(db);
    Object.assign(report, { counts, violations });
    if (
      counts.created !== expected ||
      counts.distinctIds !== expected ||
      counts.incomplete
    )
      errors.incomplete = 1;
    if (
      Object.values(violations).some(Boolean) ||
      counts.active ||
      counts.pending ||
      counts.paid !== expected ||
      counts.delivered !== (faults ? 1 : 280) ||
      counts.cancelledAssignments !== (faults ? 0 : 10) ||
      counts.expired !== (faults ? 0 : 5)
    )
      errors.invariants = 1;
    stage = 'logs';
    const workers = apis.map((api) => {
      const logs = docker('logs', api);
      if (/"level":(50|60)|UnhandledPromiseRejection/.test(logs))
        errors.server = 1;
      return logs.match(/"outcome":"offered"/g)?.length ?? 0;
    });
    report.embeddedOffers = workers;
    if (
      !faults &&
      (workers.some((n) => !n) ||
        workers.reduce((a, b) => a + b, 0) !== counts.offers)
    )
      errors.worker = 1;
  } finally {
    await db.destroy();
  }
} catch {
  errors['infrastructure-' + stage] = 1;
} finally {
  finish(report, errors, faults);
}
