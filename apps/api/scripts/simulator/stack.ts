import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import { sql, type Kysely } from 'kysely';
import { openDatabase, type DatabaseTables } from '../../src/db/database.ts';
import { createLogger } from '../../src/logger.ts';
import { postgisImage } from '../../test/integration/postgis-image.ts';
import type { SimulatorConfig } from './config.ts';
import {
  assertDisposable,
  assertRunId,
  assertTarget,
  label,
  removable,
  resourceNames,
  UnsafeTarget,
} from './safety.ts';

const execute = promisify(execFile);
export type Db = Kysely<DatabaseTables>;

async function docker(args: string[], env: Record<string, string> = {}) {
  const { stdout } = await execute('docker', args, {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, ...env },
  });
  return stdout.trim();
}

/** A remote daemon could publish "loopback" ports on another machine. */
export async function assertLocalDocker(env = process.env) {
  const endpoint = await docker([
    'context',
    'inspect',
    '--format',
    '{{.Endpoints.docker.Host}}',
  ]);
  if (env.DOCKER_HOST || !/^(npipe|unix):/.test(endpoint))
    throw new UnsafeTarget('Use the local Docker engine.');
}

async function until(test: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 150; i++) {
    if (await test().catch(() => false)) return;
    await wait(200);
  }
  throw new Error(what + ' did not start');
}

export class Stack {
  readonly run: string;
  readonly names: ReturnType<typeof resourceNames>;
  readonly secrets = {
    POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
    JWT_SECRET: randomBytes(32).toString('base64url'),
    PAYMENT_WEBHOOK_SECRET: randomBytes(32).toString('base64url'),
  };
  /** Shared by reference with the client, so a restart can refresh a port. */
  readonly urls: string[] = [];
  readonly apis: string[];
  private readonly config: SimulatorConfig;
  private handle: Db | undefined;

  constructor(run: string, config: SimulatorConfig) {
    this.run = assertRunId(run);
    this.config = config;
    this.names = resourceNames(run);
    this.apis = Array.from({ length: config.apis }, (_, i) =>
      this.names.api(i),
    );
  }

  private url(host: string) {
    return `postgresql://postgres:${this.secrets.POSTGRES_PASSWORD}@${host}/${this.names.database}`;
  }
  private async port(container: string, internal: number) {
    const value = await docker(['port', container, internal + '/tcp']);
    if (!/^127\.0\.0\.1:\d+$/.test(value))
      throw new UnsafeTarget('Expected a loopback port mapping.');
    return value;
  }
  // Values travel through the child environment, never through arguments.
  private launch(name: string, args: string[], env: Record<string, string>) {
    return docker(
      [
        'run',
        '-d',
        '--name',
        name,
        '--network',
        this.names.network,
        '--label',
        `${label}=${this.run}`,
        ...Object.keys(env).flatMap((key) => ['-e', key]),
        ...args,
      ],
      env,
    );
  }

  get db(): Db {
    if (!this.handle) throw new Error('The database is not open');
    return this.handle;
  }
  /** Loopback URL for the offline support fixture in this process. */
  async databaseUrl() {
    return this.url(await this.port(this.names.postgres, 5432));
  }
  environment() {
    const { batching, surge, rateLimits } = this.config.features;
    return {
      DATABASE_URL: this.url(this.names.postgres),
      BATCHING_ENABLED: String(batching),
      SURGE_ENABLED: String(surge),
      RATE_LIMIT_ENABLED: String(rateLimits),
      RATE_LIMIT_CLEANUP_SECONDS: '5',
      SUPPORT_AI_ENABLED: 'false',
      LOG_LEVEL: 'debug',
    };
  }

  async start() {
    await assertLocalDocker();
    const { names, secrets, config } = this;
    await docker([
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      config.image,
    ]).catch(() => {
      throw new Error(
        `Build the image first: docker build -t ${config.image} .`,
      );
    });
    await docker([
      'network',
      'create',
      '--label',
      `${label}=${this.run}`,
      names.network,
    ]);
    await this.launch(
      names.postgres,
      [
        '-p',
        '127.0.0.1::5432',
        postgisImage,
        '-c',
        'shared_preload_libraries=pg_stat_statements',
      ],
      {
        POSTGRES_PASSWORD: secrets.POSTGRES_PASSWORD,
        POSTGRES_DB: names.database,
      },
    );
    await until(
      async () =>
        (
          await docker([
            'exec',
            names.postgres,
            'pg_isready',
            '-h',
            '127.0.0.1',
            '-U',
            'postgres',
            '-d',
            names.database,
          ])
        ).includes('accepting connections'),
      'PostgreSQL',
    );
    this.handle = openDatabase(
      await this.databaseUrl(),
      createLogger('silent'),
      10_000,
    );
    // The marker is written once, by the process that created the container.
    await sql`COMMENT ON DATABASE ${sql.id(names.database)} IS ${sql.lit(names.marker)}`.execute(
      this.db,
    );
    await assertDisposable(this.db, this.run);
    await sql`CREATE EXTENSION pg_stat_statements`.execute(this.db);
    const environment = this.environment();
    await docker(
      [
        'run',
        '--rm',
        '--network',
        names.network,
        '--label',
        `${label}=${this.run}`,
        '-e',
        'DATABASE_URL',
        config.image,
        'node',
        'apps/api/dist/db/migrate.js',
      ],
      { DATABASE_URL: environment.DATABASE_URL },
    );
    for (const [index, name] of this.apis.entries()) {
      await this.launch(name, ['-p', '127.0.0.1::3000', config.image], {
        ...environment,
        JWT_SECRET: secrets.JWT_SECRET,
        PAYMENT_WEBHOOK_SECRET: secrets.PAYMENT_WEBHOOK_SECRET,
        ENABLE_EVAL_ENDPOINTS: 'true',
        DISPATCH_WORKER_ENABLED: 'false',
      });
      await this.ready(index);
    }
    await this.launch(
      names.worker,
      [config.image, 'node', 'apps/api/dist/worker.js'],
      { ...environment, DISPATCH_WORKER_CONCURRENCY: '2' },
    );
  }

  private async ready(index: number) {
    const url = 'http://' + (await this.port(this.apis[index]!, 3000));
    assertTarget(url);
    await until(
      async () => (await fetch(url + '/ready', { redirect: 'error' })).ok,
      'The API',
    );
    this.urls[index] = url;
  }

  /** A gap between stop and start lets work queue up without a worker. */
  async stopWorker() {
    await docker(['stop', '--time', '10', this.names.worker]);
  }
  async startWorker() {
    await docker(['start', this.names.worker]);
  }

  /** Only this run's own containers restart. */
  async restart(target: 'worker' | 'database' | { api: number }) {
    const name =
      target === 'worker'
        ? this.names.worker
        : target === 'database'
          ? this.names.postgres
          : this.apis[target.api];
    if (!name) throw new Error('Unknown container');
    await docker(['restart', '--time', '10', name]);
    if (typeof target === 'object') await this.ready(target.api);
  }

  async stats() {
    const roles = new Map([
      ...this.apis.map((name, i) => [name, `api_${i + 1}`] as const),
      [this.names.worker, 'worker'] as const,
      [this.names.postgres, 'postgres'] as const,
    ]);
    const output = await docker([
      'stats',
      '--no-stream',
      '--format',
      '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}',
      ...roles.keys(),
    ]);
    return output.split(/\r?\n/).flatMap((line) => {
      const [name = '', cpu = '', memory = ''] = line.split('|');
      const role = roles.get(name);
      const used = /^([\d.]+)(KiB|MiB|GiB)/.exec(memory);
      if (!role || !used) return [];
      const unit = { KiB: 1 / 1024, MiB: 1, GiB: 1024 }[
        used[2] as 'KiB' | 'MiB' | 'GiB'
      ];
      return [
        {
          role,
          cpu: Number.parseFloat(cpu),
          memoryMiB: Number(used[1]) * unit,
        },
      ];
    });
  }

  /** Streams one container's log lines. Nothing is written to disk. */
  async logs(name: string, line: (entry: Record<string, unknown>) => void) {
    const child = spawn('docker', ['logs', name], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    for await (const text of createInterface({ input: child.stdout })) {
      try {
        line(JSON.parse(text) as Record<string, unknown>);
      } catch {
        line({ level: 60, msg: 'unparsed' });
      }
    }
  }

  async describe() {
    const read = (args: string[]) => docker(args).catch(() => 'unknown');
    const [image, engine, host] = await Promise.all([
      read(['image', 'inspect', '--format', '{{.Id}}', this.config.image]),
      read(['version', '--format', '{{.Server.Version}}']),
      read(['info', '--format', '{{.NCPU}} CPUs, {{.MemTotal}} bytes']),
    ]);
    return {
      image: this.config.image,
      imageId: image,
      postgis: postgisImage,
      dockerEngine: engine,
      dockerHost: host,
      containers: `${this.apis.length} API, 1 worker, 1 PostgreSQL`,
      node: process.version,
      platform: `${process.platform} ${process.arch}`,
    };
  }

  async close() {
    await this.handle?.destroy();
    this.handle = undefined;
  }
}

/** Removes one run's containers and network. Matches both label and name. */
export async function cleanup(run: string) {
  assertRunId(run);
  await assertLocalDocker();
  const filter = `label=${label}=${run}`;
  const list = async (args: string[], format: string) =>
    (await docker([...args, '--filter', filter, '--format', format]))
      .split(/\r?\n/)
      .filter(Boolean)
      .map((name) => ({ name, run }));
  const containers = removable(await list(['ps', '-a'], '{{.Names}}'), run);
  if (containers.length) await docker(['rm', '-fv', ...containers]);
  const networks = removable(await list(['network', 'ls'], '{{.Name}}'), run);
  for (const name of networks) await docker(['network', 'rm', name]);
  return containers.length + networks.length;
}
