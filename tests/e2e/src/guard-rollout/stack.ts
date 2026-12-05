// M3 slice 4 managed suite (ADR-0021): its stack, with its own control database and TWO runtime
// instances of one environment, the guard fleet of the reference app. Runtime `a` pulls from
// management directly; runtime `b` through a test-controlled proxy (src/managed/proxy.ts) that
// can hold it on the generation it has. Each has its own cache directory and kill-switch file.
// The app gets EACHFORM_GUARD_FLEET="a=…,b=…" and no installation index. M3 slice 5
// (plan-guards.e2e.ts, ADR-0022) starts the same stack on its own state and control database, and
// so does the pre-M5 Installation Compliance suite (installation-compliance.e2e.ts, ADR-0026),
// with the Studio relay connected.
import { randomBytes } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';

import { closeDb, getDb } from '../../../../apps/reference-field-service/src/server/db/client.ts';
import { seed } from '../../../../apps/reference-field-service/src/server/db/seed.ts';
import { setup as resetAppDatabase } from '../../../../apps/reference-field-service/src/test/global-setup.ts';
import { ControlPlaneProxy } from '../managed/proxy.ts';
import { Service } from '../managed/service.ts';
import {
  ManagedStack,
  recreateDatabase,
  REPO,
  TRUST_ROOT,
  waitForHttp,
  withDatabase,
} from '../managed/stack.ts';

const STATE = `${REPO}target/e2e-managed-guard-rollout`;
export const CONTROL_DATABASE = 'eachform_control_e2e_guard_rollout';
const BIN = `${REPO}target/debug/`;

/** The kill-switch policy each runtime reads. */
export type Policy = { readonly protocol: 1; readonly deny: readonly object[] };

/** The two-runtime stack. */
export class GuardRolloutStack {
  readonly managed: ManagedStack;
  readonly proxyB: ControlPlaneProxy;
  readonly runtimeBUrl: string;
  readonly policyB: string;
  /** The settings the app got besides the fleet (the pre-M5 suite's Studio broker). */
  appSettings: Readonly<Record<string, string>> = {};
  private readonly runtimeB: Service;
  private readonly controlPlaneB: string;
  private readonly portB: number;

  constructor(
    managed: ManagedStack,
    proxyB: ControlPlaneProxy,
    controlPlaneB: string,
    portB: number,
  ) {
    this.managed = managed;
    this.proxyB = proxyB;
    this.controlPlaneB = controlPlaneB;
    this.portB = portB;
    this.runtimeBUrl = `http://127.0.0.1:${portB}`;
    this.policyB = `${managed.config.dir}/eachform-b.policy.json`;
    this.runtimeB = new Service('runtime-b', managed.logs, managed.config.echo);
    process.once('exit', () => this.runtimeB.killNow());
  }

  get runtimeAUrl(): string {
    return this.managed.runtimeUrl;
  }

  /** `a=<url>,b=<url>`: the app's and the operator CLI's EACHFORM_GUARD_FLEET. */
  get fleet(): string {
    return `a=${this.runtimeAUrl},b=${this.runtimeBUrl}`;
  }

  /** Writes both runtimes' kill-switch files (each runtime re-reads its own). */
  writePolicies(policy: Policy = { protocol: 1, deny: [] }): void {
    this.managed.writePolicy(policy);
    writeFileSync(this.policyB, `${JSON.stringify(policy, null, 2)}\n`);
  }

  /** Runtime `b` in managed mode, through its proxy, with its own cache and policy. */
  async startRuntimeB(): Promise<void> {
    const { runtimeKey: key, pollIntervalSeconds } = this.managed.config;
    const seeded = this.managed.seeded;
    this.runtimeB.start(
      `${BIN}eachform-runtime`,
      [
        'serve',
        '--control-plane',
        this.controlPlaneB,
        '--environment-id',
        seeded.environmentId,
        '--credential-file',
        seeded.tokenFiles.runtime,
        '--trust-root',
        TRUST_ROOT,
        '--cache-dir',
        `${this.managed.config.dir}/runtime-b-cache/${seeded.environmentId}`,
        '--policy-file',
        this.policyB,
        '--poll-interval',
        String(pollIntervalSeconds),
        '--listen',
        `127.0.0.1:${this.portB}`,
      ],
      {
        PATH: process.env['PATH'] ?? '',
        EACHFORM_RUNTIME_KEYS: `${key.id}:${key.secret}`,
        EACHFORM_RUNTIME_LOG: process.env['EACHFORM_RUNTIME_LOG'] ?? 'info',
      },
    );
    await waitForHttp(`${this.runtimeBUrl}/v1/health`, 'runtime b');
  }

  async stopRuntimeB(): Promise<void> {
    await this.runtimeB.stop();
  }

  async stopAll(): Promise<void> {
    await this.runtimeB.stop();
    await this.managed.stopAll();
    await this.proxyB.close();
  }
}

let current: GuardRolloutStack | undefined;

export function stack(): GuardRolloutStack {
  if (!current) throw new Error('the guard rollout stack is not started');
  return current;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return address.port;
}

/** Where a suite on this stack keeps its state, its control database and its runtime key id. */
export interface StackOptions {
  readonly state: string;
  readonly database: string;
  readonly keyId: string;
  /** More app settings, once management runs (the pre-M5 suite connects Studio here). */
  readonly appEnv?: (managed: ManagedStack) => Promise<Record<string, string>>;
}

/** Slice 4's stack (`guard-rollout.e2e.ts`). */
const SLICE_4: StackOptions = {
  state: STATE,
  database: CONTROL_DATABASE,
  keyId: 'm3-guard-rollout-1',
};

/** Management, build worker, runtimes a and b (kill switches on), the app with the fleet. */
export async function startStack(options: StackOptions = SLICE_4): Promise<GuardRolloutStack> {
  const adminUrl = process.env['E2E_CONTROL_ADMIN_URL'];
  const appDatabaseUrl = process.env['DATABASE_URL'];
  if (!adminUrl || !appDatabaseUrl) {
    throw new Error(
      'E2E_CONTROL_ADMIN_URL and DATABASE_URL are not set: run `mise run e2e:managed`',
    );
  }
  rmSync(options.state, { recursive: true, force: true });
  await resetAppDatabase();
  await seed(getDb());
  await recreateDatabase(adminUrl, options.database);
  const [management, runtimeA, runtimeB, app] = await Promise.all([
    freePort(),
    freePort(),
    freePort(),
    freePort(),
  ]);
  const managed = new ManagedStack({
    dir: options.state,
    controlDatabaseUrl: withDatabase(adminUrl, options.database),
    appDatabaseUrl,
    ports: { management, runtime: runtimeA, app },
    runtimeKey: { id: options.keyId, secret: randomBytes(32).toString('hex') },
    pollIntervalSeconds: 1,
    leaseSeconds: 86_400,
    echo: process.env['E2E_VERBOSE'] === '1',
  });
  const proxyB = new ControlPlaneProxy(`http://127.0.0.1:${management}`);
  current = new GuardRolloutStack(managed, proxyB, await proxyB.start(), runtimeB);
  await managed.prepare();
  await managed.startManagement();
  managed.startBuildWorker();
  current.writePolicies();
  await managed.startRuntime();
  await current.startRuntimeB();
  const extra = options.appEnv ? await options.appEnv(managed) : {};
  current.appSettings = extra;
  await managed.startApp(
    { EACHFORM_GUARD_FLEET: current.fleet, ...extra },
    { installationIndex: false },
  );
  return current;
}

export async function stopStack(): Promise<void> {
  await current?.stopAll();
  await closeDb();
}
