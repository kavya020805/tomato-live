import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createDemand } from './local-demand.ts';

/**
 * Starts and stops the production layout on this computer. Every secret is
 * random, stays in an ignored folder and belongs to this stack only.
 */
const root = join(import.meta.dirname, '..');
const folder = join(root, '.tools', 'local');
const envFile = join(folder, 'stack.env');
const command = process.argv[2];
const address = `http://127.0.0.1:${process.env['LOCAL_PORT'] ?? '8080'}`;
const image = process.env['LOCAL_IMAGE'] ?? 'tomato-live-api:local';
/** Hosted support with a scripted model. See ops/local-model.ts. */
const assisted = process.argv.includes('--assisted');
const roles = ['ADMIN', 'CUSTOMER', 'RESTAURANT', 'RIDER'];

function run(program: string, args: string[], input?: string) {
  execFileSync(program, args, {
    cwd: root,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'inherit', 'inherit'],
    ...(input === undefined ? {} : { input }),
  });
}
const compose = (args: string[], input?: string) =>
  run(
    'docker',
    [
      ...['compose', '--env-file', envFile, '-f', 'compose.local.yaml'],
      ...(assisted ? ['-f', 'compose.local-assisted.yaml'] : []),
      ...args,
    ],
    input,
  );

function secrets(): Map<string, string> {
  if (!existsSync(envFile)) {
    mkdirSync(folder, { recursive: true });
    const names = [
      'POSTGRES_PASSWORD',
      'API_PASSWORD',
      'PAYMENT_WEBHOOK_SECRET',
      ...roles.map((role) => `DEMO_${role}_PASSWORD`),
    ];
    writeFileSync(
      envFile,
      `JWT_SECRET=${randomBytes(32).toString('base64url')}\n` +
        names
          .map((name) => `${name}=${randomBytes(24).toString('hex')}\n`)
          .join(''),
      { mode: 0o600 },
    );
  }
  return new Map(
    readFileSync(envFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('=', 2) as [string, string]),
  );
}

/** The grants of a real release, so a forgotten table fails here first. */
function grants(): string {
  const found = /<<'SQL'\r?\n([\s\S]*?)\r?\nSQL\r?\n/.exec(
    readFileSync(join(root, 'ops', 'release'), 'utf8'),
  );
  if (!found) throw new Error('ops/release has no grants');
  return found[1]!;
}

function up() {
  const env = secrets();
  const read = (name: string) => env.get(name)!;
  if (!existsSync(join(root, 'apps', 'web', 'dist', 'index.html')))
    throw new Error('Build the page first: corepack pnpm web:build');
  // Without a connection, the image of the last start can be used again.
  if (!process.argv.includes('--no-build'))
    run('docker', ['build', '--quiet', '-t', image, '.']);
  compose(['up', '-d', '--wait', 'db']);
  const owner = `postgresql://tomato_owner:${read('POSTGRES_PASSWORD')}@db:5432/tomato_live`;
  const once = (script: string, extra: string[] = []) =>
    compose([
      'run',
      '--rm',
      '--no-deps',
      '-T',
      '-e',
      `DATABASE_URL=${owner}`,
      ...extra.flatMap((value) => ['-e', value]),
      'api',
      'node',
      `apps/api/dist/${script}.js`,
    ]);
  once('db/migrate');
  const password = read('API_PASSWORD');
  compose(
    ['exec', '-T', 'db']
      .concat(['psql', '-X', '-q', '-U', 'tomato_owner', '-d', 'tomato_live'])
      .concat(['-v', 'ON_ERROR_STOP=1']),
    `DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'tomato_api') THEN
    CREATE ROLE tomato_api LOGIN PASSWORD '${password}';
  END IF;
END $$;
${grants()}
`,
  );
  once('identity/seed-demo', [
    'NODE_ENV=development',
    ...roles.map((role) => {
      const name = `DEMO_${role}_PASSWORD`;
      return `${name}=${read(name)}`;
    }),
  ]);
  compose(['up', '-d', '--wait', '--force-recreate', 'api', 'worker', 'web']);
  console.log(
    `\nOpen ${address}\n` +
      'Operators sign in as demo-admin with DEMO_ADMIN_PASSWORD from .tools/local/stack.env.',
  );
}

if (command === 'up') up();
else if (command === 'down') compose(['down', '--volumes']);
else if (command === 'demand') {
  const secret = secrets().get('PAYMENT_WEBHOOK_SECRET')!;
  console.log(`${await createDemand(address, secret)} orders now wait.`);
} else {
  console.error(
    'Usage: node ops/local.ts up [--no-build] [--assisted]|demand|down',
  );
  process.exitCode = 1;
}
