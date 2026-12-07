// The Console as its own host (DF-9, docs/plans/console-dogfood-plan.md §3), as local processes,
// the way `mise run console:dev` (apps/management/scripts/console-dev.sh) runs it, on this
// suite's own ports, control database and storage role so it can run beside other suites:
//
// - management (web, queue worker, scheduler) with EACHFORM_CONSOLE_FEATURES on and Studio on,
//   signing with the dev SLH-DSA keys;
// - the Console's runtime, pulling the `console` app's signed snapshots from that management;
// - Studio's authoring engine (`eachform authoring serve`) on the scripted model;
// - the build worker (one Docker container per build).
//
// Postgres and S3 come from `mise run infra:up`. Binaries come from `cargo build` (target/debug).
// The storage role is created as the compose Postgres superuser, as console:dev does locally.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

import { postgresTlsConfig } from '@eachform/server/tls';
import { Client } from 'pg';

import { capture, REPO, Service, waitForHttp, type RunResult } from '../managed/service.ts';
import { recreateDatabase, withDatabase } from '../managed/stack.ts';

const BIN = `${REPO}target/debug/`;
const MANAGEMENT_DIR = `${REPO}apps/management`;
const DEV_KEYS = `${REPO}target/dev-keys/`;
export const TRUST_ROOT = `${DEV_KEYS}trust-root.json`;
const CONTRACTS = `${REPO}apps/management/eachform/contracts`;
/** The scripted model's answers for this story (the Studio turns stay real). */
export const SCRIPT = `${REPO}apps/management/eachform/studio/console-dogfood.script.json`;

/** Eachform, the provider of the `console` app, and its operator. */
export const OPERATOR = 'operator@eachform.test';
/**
 * Northwind, the customer organization of the story, is played by the dev seed's `acme`
 * organization: it already has an application of its own (`fieldservice`) with tenants, so it can
 * be a provider with a pending review, as step 4 needs.
 */
export const NORTHWIND = { slug: 'acme', owner: 'owner@acme.test' } as const;
/** Another customer organization, which must not see any of it. */
export const OTHER = {
  slug: 'birch',
  name: 'Birch Outfitters',
  owner: 'owner@birch.test',
} as const;
export const PASSWORD = 'password';
export const CONSOLE_APP_ENV = ['--app', 'console', '--env', 'development'] as const;
export const FIELDSERVICE_APP_ENV = ['--app', 'fieldservice', '--env', 'development'] as const;

/** The value at `path` in parsed JSON, or undefined. */
function pick(value: unknown, ...path: string[]): unknown {
  let at = value;
  for (const key of path)
    at = typeof at === 'object' && at !== null ? Reflect.get(at, key) : undefined;
  return at;
}

export interface ConsoleStackConfig {
  /** State directory: secrets/ (0700), logs/, runtime-cache/, the CLI's config. */
  readonly dir: string;
  /** A role that may create databases (`E2E_CONTROL_ADMIN_URL`). */
  readonly adminUrl: string;
  readonly database: string;
  /** The feature storage role (cluster-wide, so named for this suite). */
  readonly storageRole: string;
  readonly ports: {
    readonly management: number;
    readonly runtime: number;
    readonly engine: number;
  };
  readonly echo: boolean;
}

/** What setup printed: never logged. */
export interface Setup {
  readonly environmentId: string;
  /** The Console's capability catalog, registered by setup (offers pin it). */
  readonly catalogDigest: string;
  readonly northwindTenant: string;
  readonly otherTenant: string;
  readonly fieldserviceEnvironmentId: string;
  /** Tokens, in 0600 files and memory only. */
  readonly tokens: {
    readonly northwindOwner: string;
    readonly fieldserviceBroker: string;
  };
}

function secret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString('hex');
}

export class ConsoleStack {
  readonly config: ConsoleStackConfig;
  readonly logs: string;
  readonly secrets: string;
  private setupValue: Setup | undefined;
  private readonly runtimeSecret = secret();
  private readonly engineSecret = secret();
  private readonly storagePassword = secret();
  private brokerToken = '';
  private readonly web: Service;
  private readonly queue: Service;
  private readonly scheduler: Service;
  private readonly runtime: Service;
  private readonly engine: Service;
  private readonly buildWorker: Service;

  constructor(config: ConsoleStackConfig) {
    this.config = config;
    this.logs = `${config.dir}/logs`;
    this.secrets = `${config.dir}/secrets`;
    mkdirSync(this.logs, { recursive: true });
    mkdirSync(this.secrets, { recursive: true, mode: 0o700 });
    chmodSync(this.secrets, 0o700);
    const service = (name: string) => new Service(name, this.logs, config.echo);
    this.web = service('management-web');
    this.queue = service('management-queue');
    this.scheduler = service('management-scheduler');
    this.runtime = service('console-runtime');
    this.engine = service('authoring-engine');
    this.buildWorker = service('build-worker');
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

  get controlDatabaseUrl(): string {
    return withDatabase(this.config.adminUrl, this.config.database);
  }

  /** Uses a setup made earlier (a second process driving a running stack). */
  attach(setup: Setup): void {
    this.setupValue = setup;
  }

  get setup(): Setup {
    if (this.setupValue === undefined) throw new Error('prepare() the stack first');
    return this.setupValue;
  }

  private services(): Service[] {
    return [this.web, this.queue, this.scheduler, this.runtime, this.engine, this.buildWorker];
  }

  private storageUrl(): string {
    const url = new URL(this.controlDatabaseUrl);
    url.username = this.config.storageRole;
    url.password = this.storagePassword;
    return url.toString();
  }

  /**
   * Management's environment. `features` is EACHFORM_CONSOLE_FEATURES: `on` with the Console's
   * runtime, storage and Studio settings, `off` for the break-glass (the settings stay, as they
   * would in a deployment that turns features off), or `unset`.
   */
  private managementEnv(features: 'on' | 'off' | 'unset' = 'on'): NodeJS.ProcessEnv {
    const env = process.env;
    if (!env['APP_KEY']) throw new Error('APP_KEY is not set: run through mise (it loads .env)');
    const base: NodeJS.ProcessEnv = {
      ...env,
      APP_ENV: 'local',
      APP_URL: this.managementUrl,
      DATABASE_URL: this.controlDatabaseUrl,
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
      EACHFORM_STORAGE_DATABASE_URL: this.storageUrl(),
    };
    for (const name of Object.keys(base)) {
      if (name.startsWith('EACHFORM_CONSOLE_')) Reflect.deleteProperty(base, name);
    }
    if (features === 'unset') return base;
    const console: NodeJS.ProcessEnv = {
      EACHFORM_CONSOLE_FEATURES: features,
      EACHFORM_CONSOLE_RUNTIME_URL: this.runtimeUrl,
      EACHFORM_CONSOLE_RUNTIME_KEY_ID: 'console-e2e',
      EACHFORM_CONSOLE_RUNTIME_SECRET: this.runtimeSecret,
    };
    if (this.setupValue !== undefined) {
      Object.assign(console, {
        EACHFORM_CONSOLE_ENVIRONMENT_ID: this.setupValue.environmentId,
        EACHFORM_CONSOLE_STUDIO_ENGINE_URL: `http://127.0.0.1:${this.config.ports.engine}`,
        EACHFORM_CONSOLE_STUDIO_ENGINE_KEY_ID: 'console-e2e',
        EACHFORM_CONSOLE_STUDIO_ENGINE_SECRET: this.engineSecret,
        EACHFORM_CONSOLE_STUDIO_CONTROL_PLANE_URL: this.managementUrl,
        EACHFORM_CONSOLE_STUDIO_BROKER_TOKEN: this.brokerToken,
      });
    }
    return { ...base, ...console };
  }

  async management(args: readonly string[], features: 'on' | 'off' | 'unset' = 'on') {
    return capture(`${BIN}management`, args, this.managementEnv(features), MANAGEMENT_DIR);
  }

  private async must(args: readonly string[], features: 'on' | 'unset' = 'on'): Promise<RunResult> {
    const result = await this.management(args, features);
    if (result.code !== 0) {
      throw new Error(
        `management ${args[0]} exited ${result.code}:\n${result.stdout}${result.stderr}`,
      );
    }
    return result;
  }

  private keep(file: string, token: string): string {
    const path = `${this.secrets}/${file}`;
    writeFileSync(path, `${token}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  }

  /** SQL on the control database as its owner. */
  async sql<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<T[]> {
    const client = new Client(postgresTlsConfig(this.controlDatabaseUrl));
    await client.connect();
    try {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- rows the query selects
      return (await client.query(text, values)).rows as T[];
    } finally {
      await client.end();
    }
  }

  /** psql as the compose Postgres superuser (roles are cluster-wide; the suite's owner cannot). */
  private superuser(statement: string): void {
    // The statement goes on stdin, never on a command line (it may carry a password).
    const run = spawnSync(
      'docker',
      [
        'compose',
        '-f',
        `${REPO}infra/compose.yml`,
        'exec',
        '-T',
        'postgres',
        'psql',
        '-q',
        '-v',
        'ON_ERROR_STOP=1',
        '-U',
        process.env['POSTGRES_SUPERUSER'] ?? 'postgres',
        '-d',
        'postgres',
      ],
      { input: statement, env: { ...process.env }, encoding: 'utf8' },
    );
    if (run.status !== 0) throw new Error(`psql as the superuser failed: ${run.stderr}`);
  }

  /** Drops the suite's storage role (after its database is gone). */
  dropStorageRole(): void {
    this.superuser(`DROP ROLE IF EXISTS "${this.config.storageRole}";\n`);
  }

  /** After {@link stopAll}: the run's control database, then its storage role. */
  dropAll(): void {
    this.superuser(`DROP DATABASE IF EXISTS "${this.config.database}" WITH (FORCE);\n`);
    this.dropStorageRole();
  }

  /**
   * A fresh control plane: database, dev keys, migrations, the dev seed (Northwind's
   * organization, its application, tenants and CLI tokens), the other organization, the storage
   * role, and `console:setup --studio` for the operator (provider, app, environment, tenants,
   * contract, policy, runtime credential, Studio broker).
   */
  async prepare(): Promise<Setup> {
    if (!/^[a-z_][a-z0-9_]*$/.test(this.config.storageRole)) throw new Error('bad role name');
    const keys = await capture('bash', ['crates/keytool/scripts/dev-keys.sh'], process.env);
    if (keys.code !== 0) throw new Error(`keys:dev failed:\n${keys.stderr}`);
    await recreateDatabase(this.config.adminUrl, this.config.database);
    // A runtime cache keeps its highest generation as a replay floor: never past a new database.
    rmSync(`${this.config.dir}/runtime-cache`, { recursive: true, force: true });
    this.dropStorageRole();
    this.superuser(
      `CREATE ROLE "${this.config.storageRole}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD '${this.storagePassword}';\n`,
    );
    // Startup checks are configuration only, so migrate and setup run with features on.
    await this.must(['migrate', '--force']);
    const seed = await this.must(['eachform:seed-dev']);
    const line = (name: string): string => {
      const found = seed.stdout.split('\n').find((l) => l.startsWith(`${name}=`));
      if (found === undefined) throw new Error(`eachform:seed-dev printed no ${name}`);
      return found.slice(name.length + 1).trim();
    };
    const northwindOwner = line('EACHFORM_OWNER_TOKEN');
    this.keep('northwind-owner-token', northwindOwner);
    this.keep('build-worker-token', line('EACHFORM_BUILD_WORKER_TOKEN'));
    const fieldserviceEnvironmentId = line('EACHFORM_ENVIRONMENT_ID');
    // Studio for two of Northwind's own tenants: they ask Northwind to publish (step 4).
    await this.must(['eachform:seed-dev', '--app', 'fieldservice', '--tenant', 'tenant-b']);
    const app = await this.must([
      'eachform:seed-dev',
      '--app',
      'fieldservice',
      '--tenant',
      'tenant-a',
      '--studio-broker',
      '--json',
    ]);
    const brokerAnswer: unknown = JSON.parse(app.stdout.trim().split('\n').at(-1) ?? '{}');
    const brokerToken = pick(brokerAnswer, 'tokens', 'studioBroker');
    const fieldserviceBroker = typeof brokerToken === 'string' ? brokerToken : '';
    if (fieldserviceBroker === '')
      throw new Error(`seed-dev --studio-broker printed:\n${app.stdout}`);
    await this.addOtherOrganization();

    const setup = await this.must(['console:setup', '--owner', OPERATOR, '--studio', '--json']);
    const answer: unknown = JSON.parse(setup.stdout.trim().split('\n').at(-1) ?? '{}');
    const field = (...path: string[]): string => {
      let at: unknown = answer;
      for (const key of path)
        at = typeof at === 'object' && at !== null ? Reflect.get(at, key) : undefined;
      if (typeof at !== 'string' || at === '')
        throw new Error(`console:setup printed no ${path.join('.')}`);
      return at;
    };
    this.keep('console-runtime-token', field('runtimeToken'));
    this.brokerToken = field('studio', 'brokerToken');
    const tenantOf = async (slug: string) =>
      String(
        (
          await this.sql<{ id: string }>(
            'SELECT id::text AS id FROM organizations WHERE slug = $1',
            [slug],
          )
        )[0]?.id,
      );
    this.setupValue = {
      environmentId: field('environment', 'id'),
      catalogDigest: field('contract', 'catalog'),
      northwindTenant: await tenantOf(NORTHWIND.slug),
      otherTenant: await tenantOf(OTHER.slug),
      fieldserviceEnvironmentId,
      tokens: { northwindOwner, fieldserviceBroker },
    };
    return this.setupValue;
  }

  /**
   * The other customer organization and its owner. Organizations have no sign-up in the Console
   * (they come from the dev seed, `console:setup` or an operator), so this writes the rows the
   * seed writes for its own: the password is the seeded owners' (`password`), copied as its hash.
   */
  private async addOtherOrganization(): Promise<void> {
    await this.sql(
      `WITH org AS (
         INSERT INTO organizations (id, name, slug, created_at, updated_at)
         VALUES (gen_random_uuid(), $1, $2, now(), now()) RETURNING id),
       person AS (
         INSERT INTO users (name, email, email_verified_at, password, created_at, updated_at)
         SELECT 'Birch owner', $3, now(), password, now(), now() FROM users WHERE email = $4
         RETURNING id)
       INSERT INTO memberships (organization_id, user_id, role, created_at, updated_at)
       SELECT org.id, person.id, 'owner', now(), now() FROM org, person`,
      [OTHER.name, OTHER.slug, OTHER.owner, NORTHWIND.owner],
    );
  }

  /** Management's web server with features `on` (default) or `off` (the break-glass). */
  async startWeb(features: 'on' | 'off' = 'on'): Promise<void> {
    this.web.start(
      `${BIN}management`,
      ['serve', '--port', String(this.config.ports.management)],
      this.managementEnv(features),
      MANAGEMENT_DIR,
    );
    await waitForHttp(`${this.managementUrl}/login`, 'management', async (r) => r.status === 200);
  }

  startWorkers(features: 'on' | 'off' = 'on'): void {
    const env = this.managementEnv(features);
    this.queue.start(`${BIN}management`, ['queue:work'], env, MANAGEMENT_DIR);
    this.scheduler.start(`${BIN}management`, ['schedule:work'], env, MANAGEMENT_DIR);
  }

  async stopManagement(): Promise<void> {
    await Promise.all([this.web.stop(), this.queue.stop(), this.scheduler.stop()]);
  }

  /** The Console's runtime: the `console` app's snapshots, pulled from this management. */
  async startRuntime(): Promise<void> {
    this.runtime.start(
      `${BIN}eachform-runtime`,
      [
        'serve',
        '--control-plane',
        this.managementUrl,
        '--environment-id',
        this.setup.environmentId,
        '--credential-file',
        `${this.secrets}/console-runtime-token`,
        '--trust-root',
        TRUST_ROOT,
        '--cache-dir',
        `${this.config.dir}/runtime-cache`,
        '--poll-interval',
        '2',
        '--listen',
        `127.0.0.1:${this.config.ports.runtime}`,
      ],
      {
        PATH: process.env['PATH'] ?? '',
        EACHFORM_RUNTIME_KEYS: `console-e2e:${this.runtimeSecret}`,
        EACHFORM_RUNTIME_LOG: process.env['EACHFORM_RUNTIME_LOG'] ?? 'info',
      },
    );
    await waitForHttp(`${this.runtimeUrl}/v1/health`, 'console runtime');
  }

  /** Studio's engine on the scripted model, against the Console's committed exports. */
  async startEngine(): Promise<void> {
    this.engine.start(
      process.execPath,
      [
        '--conditions=@eachform/source',
        `${REPO}packages/cli/src/bin.ts`,
        'authoring',
        'serve',
        '--catalog',
        `${CONTRACTS}/console.catalog.json`,
        '--contract',
        `${CONTRACTS}/console.contract.json`,
        '--fixtures',
        `${REPO}apps/management/eachform/studio/console.preview.json`,
      ],
      {
        PATH: process.env['PATH'] ?? '',
        EACHFORM_AUTHORING_KEYS: `console-e2e:${this.engineSecret}`,
        EACHFORM_AUTHORING_LISTEN: `127.0.0.1:${this.config.ports.engine}`,
        EACHFORM_AUTHORING_MODEL: 'scripted',
        EACHFORM_AUTHORING_SCRIPT: SCRIPT,
      },
    );
    await waitForHttp(`http://127.0.0.1:${this.config.ports.engine}/v1/health`, 'authoring engine');
  }

  startBuildWorker(): void {
    this.buildWorker.start(
      `${BIN}eachform-build-worker`,
      [
        'run',
        '--control-plane',
        this.managementUrl,
        '--credential-file',
        `${this.secrets}/build-worker-token`,
        '--worker-id',
        'console-dogfood-1',
      ],
      process.env,
    );
  }

  /** Everything, after {@link prepare}. */
  async startAll(): Promise<void> {
    await this.startEngine();
    await this.startWeb();
    this.startWorkers();
    await this.startRuntime();
    this.startBuildWorker();
  }

  async stopAll(): Promise<void> {
    for (const s of this.services()) {
      // oxlint-disable-next-line no-await-in-loop -- one at a time, the build worker last
      await s.stop(s === this.buildWorker ? 60_000 : 15_000);
    }
  }

  /** The `eachform` CLI (from source) with `token`, `--json`; the token is in the environment. */
  async cli(token: string, args: readonly string[]): Promise<RunResult> {
    return capture(
      process.execPath,
      ['--conditions=@eachform/source', `${REPO}packages/cli/src/bin.ts`, ...args, '--json'],
      {
        PATH: process.env['PATH'] ?? '',
        HOME: this.config.dir,
        EACHFORM_CONFIG: `${this.secrets}/cli-config.json`,
        EACHFORM_API_URL: this.managementUrl,
        EACHFORM_TOKEN: token,
      },
      this.config.dir,
    );
  }

  /** The runtime's active generation (0 before the first). */
  async generation(): Promise<number> {
    const response = await fetch(`${this.runtimeUrl}/v1/health`, {
      signal: AbortSignal.timeout(5000),
    });
    const body: unknown = await response.json();
    const generation = pick(body, 'generation');
    return pick(body, 'state') === 'active' && typeof generation === 'number' ? generation : 0;
  }

  /** A log's text, to assert what a process said (e.g. the break-glass warning). */
  log(name: 'management-web'): string {
    return readFileSync(`${this.logs}/${name}.log`, 'utf8');
  }
}
