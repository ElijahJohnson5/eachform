// The Phase 3 managed-mode stack as local processes: the management app (Laravel Rust: web, queue
// worker and scheduler) signing with the dev SLH-DSA keys, the build worker (one Docker container
// per build), the runtime sidecar in managed mode (signed snapshots pulled from management, a
// cache directory and a kill-switch file) and the built reference app with the installation-index
// bypass configured. Used by `mise run stack:managed` (main.ts) and the Phase 3 exit-gate e2e
// (phase3.e2e.ts), which also stops and restarts pieces of it.
//
// Postgres and S3 come from `mise run infra:up`. Binaries come from `cargo build` (target/debug)
// and `next build`; the mise tasks build them first.
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, createWriteStream, mkdirSync, writeFileSync, type WriteStream } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { postgresTlsConfig } from '@eachform/server/tls';
import { Client } from 'pg';

export const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const BIN = `${REPO}target/debug/`;
const MANAGEMENT_DIR = `${REPO}apps/management`;
const APP_DIR = `${REPO}apps/reference-field-service`;
/** The dev signing keys and trust root (`mise run keys:dev`). */
export const DEV_KEYS = `${REPO}target/dev-keys/`;
export const TRUST_ROOT = `${DEV_KEYS}trust-root.json`;

/** What `eachform:seed-dev` creates. */
export const ORG = 'acme';
export const APP = 'fieldservice';
export const ENVIRONMENT = 'development';
/** Management users (password `password`). */
export const MANAGEMENT_USERS = {
  owner: 'owner@acme.test',
  engineer: 'engineer@acme.test',
  publisher: 'publisher@acme.test',
  viewer: 'viewer@acme.test',
} as const;
export const MANAGEMENT_PASSWORD = 'password';

export interface StackConfig {
  /** State directory: secrets/ (0700), runtime-cache/<environment id>/, logs/, eachform.policy.json. */
  readonly dir: string;
  /** Management's DATABASE_URL (TLS settings included). */
  readonly controlDatabaseUrl: string;
  /** The reference app's DATABASE_URL. */
  readonly appDatabaseUrl: string;
  readonly ports: { readonly management: number; readonly runtime: number; readonly app: number };
  /**
   * Where the runtime pulls from. Default: management itself. The e2e points it at a proxy it
   * controls (to tamper with what the runtime receives).
   */
  readonly runtimeControlPlane?: string;
  /** The key the runtime accepts and the app signs with. */
  readonly runtimeKey: { readonly id: string; readonly secret: string };
  readonly pollIntervalSeconds: number;
  /** Lease of the seeded environment (test environments allow >= 60 s). */
  readonly leaseSeconds: number;
  /** Also print every process's output (it always goes to logs/<name>.log). */
  readonly echo: boolean;
}

export interface Seeded {
  readonly environmentId: string;
  /** Files holding the seeded tokens (0600): never printed. */
  readonly tokenFiles: {
    readonly engineer: string;
    readonly publisher: string;
    readonly runtime: string;
    readonly buildWorker: string;
  };
  readonly tokens: { readonly engineer: string; readonly publisher: string };
}

/** A command's outcome. */
export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a command to completion, collecting its output. */
export async function capture(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd = REPO,
): Promise<RunResult> {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const code = await new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (status) => resolve(status ?? -1));
  });
  return { code, stdout, stderr };
}

/** Polls `url` until `ok` accepts the response (bounded; generous for a loaded machine). */
export async function waitForHttp(
  url: string,
  what: string,
  ok: (response: Response) => Promise<boolean> = async (r) => r.ok,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- polling
      const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
      // oxlint-disable-next-line no-await-in-loop -- polling
      if (await ok(response)) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what} did not become ready at ${url}: ${last}`);
}

/** One long-running process of the stack, logging to `logs/<name>.log`. */
class Service {
  private child: ChildProcess | undefined;
  private log: WriteStream | undefined;
  private exited: Promise<unknown> | undefined;

  readonly name: string;
  private readonly logDir: string;
  private readonly echo: boolean;

  // Plain fields, no parameter properties: `stack:managed` runs this file with Node's type
  // stripping, which does not support them.
  constructor(name: string, logDir: string, echo: boolean) {
    this.name = name;
    this.logDir = logDir;
    this.echo = echo;
  }

  get running(): boolean {
    return this.child !== undefined;
  }

  start(command: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd = REPO): void {
    if (this.child !== undefined) throw new Error(`${this.name} is already running`);
    this.log ??= createWriteStream(`${this.logDir}/${this.name}.log`, { flags: 'a' });
    const log = this.log;
    log.write(`\n--- ${new Date().toISOString()} start ${command} ${args.join(' ')}\n`);
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const write = (chunk: Buffer) => {
      log.write(chunk);
      if (this.echo) process.stderr.write(`[${this.name}] ${chunk.toString()}`);
    };
    child.stdout?.on('data', write);
    child.stderr?.on('data', write);
    this.exited = new Promise<void>((resolve) => {
      child.on('exit', (code, signal) => {
        log.write(`--- ${new Date().toISOString()} exit ${String(code ?? signal)}\n`);
        if (this.child === child) this.child = undefined;
        resolve();
      });
    });
    this.child = child;
  }

  /** SIGTERM, then SIGKILL after `graceMs`; resolves once the process is gone. */
  async stop(graceMs = 15_000): Promise<void> {
    const child = this.child;
    if (child === undefined) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
    await this.exited;
    clearTimeout(timer);
    this.child = undefined;
  }

  /** Synchronous kill for process exit handlers. */
  killNow(): void {
    this.child?.kill('SIGKILL');
  }
}

/** The managed-mode stack. Call {@link prepare} once, then start the pieces. */
export class ManagedStack {
  readonly logs: string;
  readonly secrets: string;
  readonly policyFile: string;
  private seededValue: Seeded | undefined;
  private readonly web: Service;
  private readonly queue: Service;
  private readonly scheduler: Service;
  private readonly buildWorker: Service;
  private readonly runtime: Service;
  private readonly app: Service;

  readonly config: StackConfig;

  constructor(config: StackConfig) {
    this.config = config;
    this.logs = `${config.dir}/logs`;
    this.secrets = `${config.dir}/secrets`;
    this.policyFile = `${config.dir}/eachform.policy.json`;
    mkdirSync(this.logs, { recursive: true });
    mkdirSync(this.secrets, { recursive: true, mode: 0o700 });
    chmodSync(this.secrets, 0o700);
    const service = (name: string) => new Service(name, this.logs, config.echo);
    this.web = service('management-web');
    this.queue = service('management-queue');
    this.scheduler = service('management-scheduler');
    this.buildWorker = service('build-worker');
    this.runtime = service('runtime');
    this.app = service('reference-app');
    // Never leave orphans behind if the test process dies.
    process.once('exit', () => {
      for (const s of this.services()) s.killNow();
    });
  }

  get managementUrl(): string {
    return `http://127.0.0.1:${this.config.ports.management}`;
  }

  get runtimeUrl(): string {
    return `http://127.0.0.1:${this.config.ports.runtime}`;
  }

  /** The app's public origin (the slot route accepts only this origin). */
  get appUrl(): string {
    return `http://localhost:${this.config.ports.app}`;
  }

  /**
   * The runtime's cache directory, one per environment: a cache keeps the highest generation it
   * ever activated as its replay floor, so it must not outlive a recreated control plane.
   */
  get cacheDir(): string {
    return `${this.config.dir}/runtime-cache/${this.seeded.environmentId}`;
  }

  get seeded(): Seeded {
    if (this.seededValue === undefined) throw new Error('prepare() the stack first');
    return this.seededValue;
  }

  private services(): Service[] {
    return [this.app, this.runtime, this.buildWorker, this.scheduler, this.queue, this.web];
  }

  private managementEnv(): NodeJS.ProcessEnv {
    const env = process.env;
    if (!env['APP_KEY']) {
      throw new Error(
        'APP_KEY is not set: run `mise run bootstrap` (it writes one into .env) and start this through mise',
      );
    }
    return {
      ...env,
      APP_ENV: 'local',
      APP_URL: this.managementUrl,
      DATABASE_URL: this.config.controlDatabaseUrl,
      AWS_ACCESS_KEY_ID: env['S3_ACCESS_KEY_ID'] ?? 'eachform-dev',
      AWS_SECRET_ACCESS_KEY: env['S3_SECRET_ACCESS_KEY'] ?? 'eachform-dev-secret',
      AWS_DEFAULT_REGION: env['S3_REGION'] ?? 'us-east-1',
      AWS_BUCKET: env['S3_BUCKET'] ?? 'artifacts',
      AWS_ENDPOINT: env['S3_ENDPOINT'] ?? 'http://127.0.0.1:8333',
      AWS_USE_PATH_STYLE_ENDPOINT: 'true',
      QUEUE_CONNECTION: 'database',
      CACHE_STORE: 'database',
      EACHFORM_SIGNING_KEY_FILE: `${DEV_KEYS}online.key.json`,
      EACHFORM_SIGNING_CERT_FILE: `${DEV_KEYS}online.cert.json`,
      EACHFORM_TRUST_ROOT_FILE: TRUST_ROOT,
    };
  }

  private async management(args: readonly string[]): Promise<RunResult> {
    return capture(`${BIN}management`, args, this.managementEnv(), MANAGEMENT_DIR);
  }

  /**
   * Dev keys (idempotent), management migrations, then `eachform:seed-dev`: organization, users,
   * app, environment (lease from the config), tenants and fresh tokens, written to 0600 files.
   */
  async prepare(): Promise<Seeded> {
    const keys = await capture('bash', ['crates/keytool/scripts/dev-keys.sh'], process.env);
    if (keys.code !== 0) throw new Error(`keys:dev failed:\n${keys.stderr}`);
    const migrated = await this.management(['migrate', '--force']);
    if (migrated.code !== 0)
      throw new Error(`migrate failed:\n${migrated.stdout}${migrated.stderr}`);
    const seed = await this.management([
      'eachform:seed-dev',
      '--lease-seconds',
      String(this.config.leaseSeconds),
    ]);
    if (seed.code !== 0) throw new Error(`eachform:seed-dev failed:\n${seed.stderr}`);
    const value = (name: string): string => {
      const line = seed.stdout.split('\n').find((l) => l.startsWith(`${name}=`));
      if (line === undefined) throw new Error(`eachform:seed-dev printed no ${name}`);
      return line.slice(name.length + 1).trim();
    };
    const secret = (file: string, token: string): string => {
      const path = `${this.secrets}/${file}`;
      writeFileSync(path, `${token}\n`, { mode: 0o600 });
      chmodSync(path, 0o600);
      return path;
    };
    const engineer = value('EACHFORM_ENGINEER_TOKEN');
    const publisher = value('EACHFORM_PUBLISHER_TOKEN');
    this.seededValue = {
      environmentId: value('EACHFORM_ENVIRONMENT_ID'),
      tokenFiles: {
        engineer: secret('engineer-token', engineer),
        publisher: secret('publisher-token', publisher),
        runtime: secret('runtime-token', value('EACHFORM_RUNTIME_TOKEN')),
        buildWorker: secret('build-worker-token', value('EACHFORM_BUILD_WORKER_TOKEN')),
      },
      tokens: { engineer, publisher },
    };
    return this.seededValue;
  }

  /** The management web server (waits until it answers). */
  async startWeb(): Promise<void> {
    this.web.start(
      `${BIN}management`,
      ['serve', '--port', String(this.config.ports.management)],
      this.managementEnv(),
      MANAGEMENT_DIR,
    );
    await waitForHttp(`${this.managementUrl}/login`, 'management', async (r) => r.status === 200);
  }

  /** The queue worker (snapshot publication jobs) and the scheduler (outbox sweep, reissue). */
  startWorkers(): void {
    this.queue.start(`${BIN}management`, ['queue:work'], this.managementEnv(), MANAGEMENT_DIR);
    this.scheduler.start(
      `${BIN}management`,
      ['schedule:work'],
      this.managementEnv(),
      MANAGEMENT_DIR,
    );
  }

  /** The whole control plane: web, queue worker, scheduler. */
  async startManagement(): Promise<void> {
    await this.startWeb();
    this.startWorkers();
  }

  /** Stops the control plane (web, queue worker, scheduler): a management outage. */
  async stopManagement(): Promise<void> {
    await Promise.all([this.web.stop(), this.queue.stop(), this.scheduler.stop()]);
  }

  async stopWorkers(): Promise<void> {
    await Promise.all([this.queue.stop(), this.scheduler.stop()]);
  }

  /** The build worker: leases builds and runs each in a fresh container of the build image. */
  startBuildWorker(): void {
    this.buildWorker.start(
      `${BIN}eachform-build-worker`,
      [
        'run',
        '--control-plane',
        this.managementUrl,
        '--credential-file',
        this.seeded.tokenFiles.buildWorker,
        '--worker-id',
        'managed-stack-1',
      ],
      process.env,
    );
  }

  async stopBuildWorker(): Promise<void> {
    await this.buildWorker.stop(60_000);
  }

  /** Writes the runtime's kill-switch file (`kill-switch-policy`); the runtime re-reads it. */
  writePolicy(policy: object = { protocol: 1, deny: [], disable: [] }): void {
    writeFileSync(this.policyFile, `${JSON.stringify(policy, null, 2)}\n`);
  }

  /**
   * The runtime in managed mode (waits until its health answers). `killSwitch: false` starts it
   * without `--policy-file`: no local kill switch at all (optional in both modes).
   */
  async startRuntime(options: { readonly killSwitch?: boolean } = {}): Promise<void> {
    const { runtimeKey: key, ports } = this.config;
    const policy = options.killSwitch === false ? [] : ['--policy-file', this.policyFile];
    this.runtime.start(
      `${BIN}eachform-runtime`,
      [
        'serve',
        '--control-plane',
        this.config.runtimeControlPlane ?? this.managementUrl,
        '--environment-id',
        this.seeded.environmentId,
        '--credential-file',
        this.seeded.tokenFiles.runtime,
        '--trust-root',
        TRUST_ROOT,
        '--cache-dir',
        this.cacheDir,
        ...policy,
        '--poll-interval',
        String(this.config.pollIntervalSeconds),
        '--listen',
        `127.0.0.1:${ports.runtime}`,
      ],
      {
        PATH: process.env['PATH'] ?? '',
        EACHFORM_RUNTIME_KEYS: `${key.id}:${key.secret}`,
        EACHFORM_RUNTIME_LOG: process.env['EACHFORM_RUNTIME_LOG'] ?? 'info',
      },
    );
    await waitForHttp(`${this.runtimeUrl}/v1/health`, 'runtime');
  }

  async stopRuntime(): Promise<void> {
    await this.runtime.stop();
  }

  /**
   * The built reference app (`next start`), signing with the runtime's key, index bypass on.
   * `extraEnv` adds app settings a suite needs (the Studio relay's control-plane URL and broker).
   * `installationIndex: false` leaves the signed installation index (the guard outage bypass)
   * unconfigured, as a host without guard infrastructure would.
   */
  async startApp(
    extraEnv: NodeJS.ProcessEnv = {},
    options: { readonly installationIndex?: boolean } = {},
  ): Promise<void> {
    const { runtimeKey: key, ports } = this.config;
    const index =
      options.installationIndex === false
        ? {}
        : {
            // Managed mode: the signed installation index (outage bypass for proven guardless tenants).
            EACHFORM_TRUST_ROOT: TRUST_ROOT,
            EACHFORM_ENVIRONMENT_ID: this.seeded.environmentId,
          };
    const inherited = { ...process.env };
    delete inherited['EACHFORM_TRUST_ROOT'];
    delete inherited['EACHFORM_ENVIRONMENT_ID'];
    this.app.start(
      process.execPath,
      [`${APP_DIR}/node_modules/next/dist/bin/next`, 'start', '-p', String(ports.app)],
      {
        ...inherited,
        NODE_ENV: 'production',
        NEXT_TELEMETRY_DISABLED: '1',
        DATABASE_URL: this.config.appDatabaseUrl,
        PORT: String(ports.app),
        APP_ORIGIN: this.appUrl,
        EACHFORM_RUNTIME_URL: this.runtimeUrl,
        EACHFORM_RUNTIME_KEY_ID: key.id,
        EACHFORM_RUNTIME_SECRET: key.secret,
        ...index,
        ...extraEnv,
      },
      APP_DIR,
    );
    await waitForHttp(`${this.appUrl}/login`, 'reference app', async (r) => r.status === 200);
  }

  /** Starts everything after {@link prepare}. */
  async startAll(): Promise<void> {
    await this.startManagement();
    this.startBuildWorker();
    this.writePolicy();
    await this.startRuntime();
    await this.startApp();
  }

  async stopAll(): Promise<void> {
    for (const s of this.services()) {
      // oxlint-disable-next-line no-await-in-loop -- app first, control plane last
      await s.stop(s === this.buildWorker ? 60_000 : 15_000);
    }
  }

  /**
   * Runs the `eachform` CLI (from source) as the engineer or the publisher, with `--json`; the
   * token travels in the environment, never on the command line.
   */
  async cli(as: 'engineer' | 'publisher', args: readonly string[]): Promise<RunResult> {
    return capture(
      process.execPath,
      ['--conditions=@eachform/source', `${REPO}packages/cli/src/bin.ts`, ...args, '--json'],
      {
        PATH: process.env['PATH'] ?? '',
        HOME: this.config.dir,
        EACHFORM_CONFIG: `${this.secrets}/cli-config.json`,
        EACHFORM_API_URL: this.managementUrl,
        EACHFORM_TOKEN: this.seeded.tokens[as],
      },
    );
  }
}

/** Recreates `database` (owned by the URL's role, which needs CREATEDB) for a fresh control plane. */
export async function recreateDatabase(adminUrl: string, database: string): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(database)) throw new Error(`bad database name ${database}`);
  const client = new Client(postgresTlsConfig(adminUrl));
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await client.query(`CREATE DATABASE ${database}`);
  } finally {
    await client.end();
  }
}

/** `url` with its database name replaced. */
export function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}
