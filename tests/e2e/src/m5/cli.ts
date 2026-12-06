// `scripts/m5.sh <command>`: the owner's M5′ run (adaptive experience plan §14; docs/m5/runbook.md).
//
//   up [--scripted] [--resume]   the frozen stack in the foreground (Ctrl-C stops it)
//   report [--held-out pass|fail] [--limiting "<primitive>"] [--out <file>]
//   seal [--file <path>] | open [--file <path>]
//   reshape install|disable      the E6-x job-page reshape for Acme (a provider action)
//   reset                        drop the run's databases and state (seal and reports stay)
//
// Reads the repo's .env through mise (`mise exec`): Postgres port and role passwords, APP_KEY.
// Model keys come from your shell's environment and go only to the reference app's process.
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { chromium } from 'playwright';

import { capture, recreateDatabase, REPO, withDatabase } from '../managed/stack.ts';
import { appendCheck, recordFreeze } from './freeze-record.ts';
import { makeReport } from './make-report.ts';
import { readFreeze } from './manifest.ts';
import { chooseModel } from './model.ts';
import { rehearsalSteps } from './script.ts';
import { DEFAULT_TEXT_FILE, openSealed, sealFile } from './seal.ts';
import type { ProviderSetup } from './setup.ts';
import { disableReshape, installReshape, providerSetup } from './setup.ts';
import type { Cli, StackFile } from './stack.ts';
import { parsed, startM5Stack } from './stack.ts';

const STATE = `${REPO}target/m5-run`;
const FREEZE = `${REPO}docs/m5/freeze.md`;
const CHECKS = `${STATE}/frozen-checks.jsonl`;
const CONTROL_DATABASE = 'eachform_control_m5_run';
const APP_DATABASE = 'fieldservice_m5run_test';

const out = (line = '') => process.stdout.write(`${line}\n`);

function env(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : value;
}

function postgres(role: string, password: string, database: string): string {
  const pgPort = env('POSTGRES_PORT', '54320');
  const ca = process.env['PGSSLROOTCERT'];
  if (!ca) throw new Error('PGSSLROOTCERT is not set: run this through scripts/m5.sh (mise exec)');
  return `postgres://${role}:${encodeURIComponent(password)}@127.0.0.1:${pgPort}/${database}?sslmode=verify-full&sslrootcert=${ca}`;
}

const controlAdminUrl = () =>
  postgres(
    'eachform_control_test',
    env('EACHFORM_CONTROL_TEST_DB_PASSWORD', 'eachform_control_test'),
    'postgres',
  );
const appDatabaseUrl = () =>
  postgres(
    'fieldservice_test',
    env('FIELDSERVICE_TEST_DB_PASSWORD', 'fieldservice_test'),
    APP_DATABASE,
  );

function port(name: string, fallback: number): number {
  const value = Number(env(name, String(fallback)));
  if (!Number.isInteger(value) || value <= 0 || value > 65_535) throw new Error(`bad ${name}`);
  return value;
}

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the caller names what `up` wrote
function readJson<T>(path: string, what: string): T {
  if (!existsSync(path))
    throw new Error(`no ${what} (${path}): start the run with scripts/m5.sh up`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by `up`
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/** The CLI as the provider, against a running (or stopped) run's control plane. */
function cliFor(file: StackFile): Cli {
  return async (as, ...args) => {
    const token = readFileSync(file.tokenFiles[as], 'utf8').trim();
    const result = await capture(
      process.execPath,
      ['--conditions=@eachform/source', `${REPO}packages/cli/src/bin.ts`, ...args, '--json'],
      {
        PATH: process.env['PATH'] ?? '',
        HOME: STATE,
        EACHFORM_CONFIG: `${STATE}/secrets/cli-config.json`,
        EACHFORM_API_URL: file.managementUrl,
        EACHFORM_TOKEN: token,
      },
    );
    return parsed(result, args);
  };
}

/** Says which model `up` would use, or why there is none (exit 2), before anything is built. */
function noModel(reason: string): void {
  out(reason);
  out('');
  out('The M5′ run needs a real model. Export a key in this shell and run again, for example:');
  out('  export ANTHROPIC_API_KEY=…            # or OPENAI_API_KEY=…');
  out('  scripts/m5.sh up');
  out('');
  out('For a dry run without paid calls, Studio can answer from the rehearsal script instead');
  out('(it only understands the rehearsal’s own sentences; see docs/m5/runbook.md):');
  out('  scripts/m5.sh up --scripted');
  process.exitCode = 2;
}

function checkModel(scripted: boolean): void {
  const model = chooseModel(process.env, scripted ? `${STATE}-script.json` : undefined);
  if (model.kind === 'none') noModel(model.reason);
  else out(`Model: ${model.kind}: ${model.model}`);
}

async function up(scripted: boolean, resume: boolean): Promise<void> {
  let script: string | undefined;
  if (scripted) {
    script = `${STATE}-script.json`;
    writeFileSync(script, JSON.stringify({ script: 1, steps: rehearsalSteps() }));
  }
  const model = chooseModel(process.env, script);
  if (model.kind === 'none') {
    noModel(model.reason);
    return;
  }
  const browser = await chromium.launch();
  out(
    `Starting the frozen M5′ stack (${resume ? 'resuming' : 'fresh databases'}, model ${model.kind}: ${model.model})…`,
  );
  const m5 = await startM5Stack(browser, {
    dir: STATE,
    controlDatabase: CONTROL_DATABASE,
    controlAdminUrl: controlAdminUrl(),
    appDatabaseUrl: appDatabaseUrl(),
    model,
    resume,
    ports: {
      app: port('M5_APP_PORT', 3005),
      management: port('M5_MANAGEMENT_PORT', 8005),
      runtime: port('M5_RUNTIME_PORT', 7175),
    },
    echo: process.env['M5_VERBOSE'] === '1',
  });
  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    out('\nStopping the M5′ stack… (your run is kept: `scripts/m5.sh up --resume` continues it)');
    clearInterval(timer);
    await m5.stop();
    process.exit(0);
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
  try {
    const setupFile = `${STATE}/setup.json`;
    let setup: ProviderSetup;
    if (resume && existsSync(setupFile)) {
      setup = readJson<ProviderSetup>(setupFile, 'provider setup');
    } else {
      out('Provider setup: contract and catalog, Recommended policy, reshape fixture…');
      setup = await providerSetup(m5.cli, m5.file.runtimeUrl, `${STATE}/provider`);
      writeFileSync(setupFile, `${JSON.stringify(setup, null, 2)}\n`);
    }
    await browser.close();
    const manifest =
      resume && existsSync(FREEZE)
        ? readFreeze(FREEZE)
        : await recordFreeze({
            purpose: scripted ? 'dry-run' : 'owner-run',
            stack: m5.file,
            setup,
            model,
            out: FREEZE,
          });
    await appendCheck(CHECKS, manifest.parts);
    timer = setInterval(
      () => void appendCheck(CHECKS, manifest.parts).catch(() => undefined),
      60_000,
    );
    out('');
    out('The M5′ stack is up and frozen (Ctrl-C stops it; the run is kept).');
    out(`  FieldOps (the app)   ${m5.file.appUrl}   admin@acme.test / field-service-demo`);
    out(
      `                       Studio: Customize on any page, or ${m5.file.appUrl}/settings/customize`,
    );
    out(
      `                       a member: supervisor@acme.test; the other tenant: supervisor@birch.test`,
    );
    out(`  FieldOps Console     ${m5.file.managementUrl}   owner@acme.test / password`);
    out(
      `  Model                ${model.kind}: ${model.model}${model.kind === 'scripted' ? ' (dry run)' : ''}`,
    );
    out(`  Freeze manifest      docs/m5/freeze.md (recorded ${manifest.recordedAt})`);
    out(`  Logs                 target/m5-run/logs/`);
    out('');
    out('Follow docs/m5/runbook.md. When you are done: scripts/m5.sh report');
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    await browser.close().catch(() => undefined);
    await m5.stop();
    process.exit(1);
  }
}

async function report(values: {
  'held-out'?: string;
  limiting?: string;
  out?: string;
}): Promise<void> {
  const file = readJson<StackFile>(`${STATE}/stack.json`, 'run');
  const verdict = values['held-out'];
  if (verdict !== undefined && verdict !== 'pass' && verdict !== 'fail') {
    throw new Error('--held-out is pass or fail');
  }
  if (verdict === 'fail' && !values.limiting)
    throw new Error('a failed held-out request needs --limiting "<primitive>"');
  const date = new Date().toISOString().slice(0, 10);
  const target = values.out ?? `${REPO}docs/m5/run-${date}.md`;
  const metrics = await makeReport({
    title: `M5′ run ${date}`,
    controlDatabaseUrl: withDatabase(controlAdminUrl(), file.controlDatabase),
    freezeFile: FREEZE,
    checksFile: CHECKS,
    managementUrl: file.managementUrl,
    out: target,
    ...(verdict === undefined
      ? {}
      : {
          heldOut: {
            expressible: verdict,
            ...(values.limiting ? { limiting: values.limiting } : {}),
          },
        }),
  });
  out(`Wrote ${target.replace(REPO, '')}: ${metrics.features.length} feature(s).`);
}

async function reshape(action: string | undefined): Promise<void> {
  const file = readJson<StackFile>(`${STATE}/stack.json`, 'run');
  const setup = readJson<ProviderSetup>(`${STATE}/setup.json`, 'provider setup');
  const cli = cliFor(file);
  if (action === 'install') {
    await installReshape(cli, setup.reshape.artifact);
    out(
      'Installed the job-page reshape for Acme. Open a job as supervisor@acme.test within a few seconds.',
    );
  } else if (action === 'disable') {
    await disableReshape(cli);
    out('Disabled the reshape for Acme: the job page shows FieldOps’s default again.');
  } else {
    throw new Error('scripts/m5.sh reshape install|disable');
  }
}

async function reset(): Promise<void> {
  await recreateDatabase(controlAdminUrl(), CONTROL_DATABASE);
  rmSync(STATE, { recursive: true, force: true });
  rmSync(`${STATE}-script.json`, { force: true });
  out(
    'Reset: the run’s control database is empty and target/m5-run is gone. `scripts/m5.sh up` starts fresh',
  );
  out('(it also resets the app database). The seal, the freeze manifest and reports are kept.');
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      scripted: { type: 'boolean' },
      resume: { type: 'boolean' },
      file: { type: 'string' },
      'held-out': { type: 'string' },
      limiting: { type: 'string' },
      out: { type: 'string' },
    },
  });
  switch (command) {
    case 'up':
      return up(values.scripted ?? false, values.resume ?? false);
    case 'model':
      return checkModel(values.scripted ?? false);
    case 'report':
      return report(values);
    case 'seal': {
      const seal = sealFile(values.file ?? DEFAULT_TEXT_FILE);
      out(
        `Sealed ${seal.bytes} bytes as ${seal.digest}. Commit docs/m5/sealed/held-out.seal.json; keep the text where it is.`,
      );
      return undefined;
    }
    case 'open': {
      const { text, opened } = openSealed(values.file ?? DEFAULT_TEXT_FILE);
      out(`The held-out request matches its seal (opened ${opened.openedAt}):`);
      out('');
      out(text);
      return undefined;
    }
    case 'reshape':
      return reshape(positionals[0]);
    case 'reset':
      return reset();
    default:
      out(
        'scripts/m5.sh up [--scripted] [--resume] | report [--held-out pass|fail --limiting "<primitive>"]',
      );
      out(
        '              | seal [--file <path>] | open [--file <path>] | reshape install|disable | reset',
      );
      process.exitCode = command === undefined || command === 'help' ? 0 : 2;
      return undefined;
  }
}

await main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
