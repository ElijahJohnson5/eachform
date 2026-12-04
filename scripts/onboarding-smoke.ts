// M2 Level 1 onboarding smoke (`mise run onboarding:smoke`, docs/phase0/m2-slice2-onboarding.md).
//
// Provider side: builds the Eachform dev kit (`scripts/devkit-pack.ts`: runtime image archive, SDK
// tarballs, demo fixture, manifest). Developer side, timed: copies examples/independent-host and
// the kit to a fresh directory outside the repository and follows the template's README with a
// scrubbed environment (no repository .env, no mise, no cargo on PATH): npm install,
// npm run eachform:trust, npm run eachform:up, npm start. The smoke test then asserts the Level 1
// panel and the authorization and isolation checks in Chromium. Negative checks first prove the
// actionable errors (tampered image archive, Docker unreachable or missing, port taken), and the
// run ends with npm run eachform:down and a cleanup check.
//
// Environment:
//   ONBOARDING_COLD=1            empty npm cache, and the kit's runtime image removed from Docker
//   ONBOARDING_KIT=<dir>         use this prebuilt kit (default: build target/eachform-devkit)
//   ONBOARDING_KEEP=1            keep the app directory after the run
//   ONBOARDING_HOST_PORT         default 3310 (the template's appOrigin)
//   ONBOARDING_RUNTIME_PORT      default 7310 (the template's runtimePort)
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

import { readDevkitManifest } from '../packages/cli/src/devkit.ts';
import { DEFAULT_KIT, packDevkit } from './devkit-pack.ts';
import { repo } from './lib/sdk-pack.ts';

const template = join(repo, 'examples/independent-host');
const state = join(repo, 'target/onboarding-smoke');
const cold = process.env['ONBOARDING_COLD'] === '1';
const keep = process.env['ONBOARDING_KEEP'] === '1';
const prebuiltKit = process.env['ONBOARDING_KIT'] || undefined;
const hostPort = Number(process.env['ONBOARDING_HOST_PORT'] ?? 3310);
const runtimePort = Number(process.env['ONBOARDING_RUNTIME_PORT'] ?? 7310);
const appOrigin = `http://127.0.0.1:${hostPort}`;
const runtimeOrigin = `http://127.0.0.1:${runtimePort}`;

interface Phase {
  readonly phase: string;
  readonly ms: number;
  /** Part of the developer's path to the first rendered panel. */
  readonly developer: boolean;
}

const phases: Phase[] = [];
const children: ChildProcess[] = [];

async function phase<T>(name: string, developer: boolean, body: () => Promise<T> | T): Promise<T> {
  const t0 = performance.now();
  console.log(`--- ${name}`);
  const result = await body();
  phases.push({ phase: name, ms: Math.round(performance.now() - t0), developer });
  return result;
}

/** The outside app sees none of the repository's environment (.env, mise): only these. */
function appEnv(extra: Record<string, string> = {}, path?: string): NodeJS.ProcessEnv {
  const passthrough = [
    'HOME',
    'LANG',
    'TMPDIR',
    'PLAYWRIGHT_BROWSERS_PATH',
    'DOCKER_HOST',
    'DOCKER_CONTEXT',
    'DOCKER_CONFIG',
  ] as const;
  return {
    PATH: path ?? `${dirname(process.execPath)}:/usr/bin:/bin`,
    ...Object.fromEntries(
      passthrough.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])),
    ),
    ...extra,
  };
}

interface Result {
  readonly status: number | null;
  readonly output: string;
}

/** Runs a command in the app, echoing and capturing its output. Throws on failure unless `allowFail`. */
function inApp(
  app: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv; allowFail?: boolean; npmCli?: boolean } = {},
): Result {
  // `npmCli`: npm's own entry point under this node, for a PATH without bash (mise's npm is a
  // bash wrapper).
  const [command, prefix] = options.npmCli
    ? [
        process.execPath,
        [join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')],
      ]
    : ['npm', []];
  const result = spawnSync(command, [...prefix, ...args], {
    cwd: app,
    env: options.env ?? appEnv(),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 900_000,
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (output.trim() !== '') process.stdout.write(`${output.trimEnd().replace(/^/gm, '  | ')}\n`);
  if (!options.allowFail && result.status !== 0) {
    throw new Error(`npm ${args.join(' ')} exited with ${result.status ?? result.signal}`);
  }
  return { status: result.status, output };
}

function docker(args: readonly string[]): { status: number | null; stdout: string } {
  const result = spawnSync('docker', [...args], { encoding: 'utf8', timeout: 120_000 });
  return { status: result.status, stdout: (result.stdout ?? '').trim() };
}

async function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () =>
      server.close(() => done(true)),
    );
  });
}

async function waitFor(url: string, child: ChildProcess, name: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`${name} exited with ${child.exitCode}`);
    try {
      // oxlint-disable-next-line no-await-in-loop -- polling
      if ((await fetch(url, { signal: AbortSignal.timeout(250) })).ok) return;
    } catch {
      // not listening yet
    }
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${name} not ready at ${url} after 30 s`);
}

function expectRefusal(what: string, result: Result, pattern: RegExp): void {
  if (result.status === 0) throw new Error(`${what}: npm run eachform:up succeeded`);
  if (!pattern.test(result.output)) throw new Error(`${what}: the error does not match ${pattern}`);
  console.log(`ok - ${what}: refused with an actionable error`);
}

async function mode(path: string): Promise<string> {
  return ((await stat(path)).mode & 0o777).toString(8);
}

/** `ok  <step> (<ms> ms)` lines of `eachform dev up`. */
function upSteps(output: string): { step: string; ms: number }[] {
  return [...output.matchAll(/^\s*\|?\s*ok {2}(.+) \((\d+) ms\)$/gm)].map((m) => ({
    step: m[1] ?? '',
    ms: Number(m[2]),
  }));
}

async function main(): Promise<void> {
  for (const port of [hostPort, runtimePort]) {
    // oxlint-disable-next-line no-await-in-loop -- two ports, one by one
    if (!(await portFree(port))) throw new Error(`port ${port} is in use; set ONBOARDING_*_PORT`);
  }
  await mkdir(state, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), 'eachform-onboarding-'));
  const app = join(scratch, 'acme-jobs');
  const npmCache = cold ? join(scratch, 'npm-cache') : join(state, 'npm-cache');
  console.log(
    `app: ${app} (${cold ? 'cold: empty npm cache, runtime image not in Docker' : `npm cache ${npmCache}`})`,
  );
  let upOutput = '';
  let smokeOutput = '';
  const checks: string[] = [];

  try {
    // --- Provider ---------------------------------------------------------------------------
    const kitDir =
      prebuiltKit ??
      (await phase(
        'provider: build the dev kit',
        false,
        async () => (await packDevkit(DEFAULT_KIT)).dir,
      ));
    const kit = await readDevkitManifest(kitDir);
    const imageIds = [kit.runtime.image.manifestDigest, kit.runtime.image.id];
    const imagePresent = (): boolean =>
      imageIds.some((id) => docker(['image', 'inspect', '--format', '{{.Id}}', id]).status === 0);
    if (cold) {
      await phase('cold: remove the kit image from Docker', false, () => {
        for (const id of imageIds) docker(['image', 'rm', '--force', id]);
        if (imagePresent()) throw new Error(`cannot remove ${imageIds[0]} from Docker (in use?)`);
      });
    }

    // --- Developer: get the app and the kit, install, trust ----------------------------------
    await phase('get the app and the kit (copy)', true, async () => {
      await cp(template, app, {
        recursive: true,
        filter: (source) =>
          !/(^|[/\\])(node_modules|public|vendor|eachform-devkit|\.eachform)([/\\]|$)|package-lock\.json$|contract\.json$/.test(
            relative(template, source),
          ),
      });
      await cp(kitDir, join(app, 'eachform-devkit'), { recursive: true });
      if (hostPort !== 3310 || runtimePort !== 7310) {
        const file = join(app, 'eachform.dev.json');
        const config = JSON.parse(await readFile(file, 'utf8'));
        await writeFile(file, JSON.stringify({ ...config, appOrigin, runtimePort }, null, 2));
      }
    });
    await phase('npm install', true, () =>
      inApp(app, ['install', '--no-audit', '--no-fund', '--cache', npmCache]),
    );
    await phase('npm run eachform:trust', true, () => inApp(app, ['run', '-s', 'eachform:trust']));

    // --- Negative checks (not part of the developer's time) ----------------------------------
    await phase('negative checks', false, async () => {
      const archive = join(app, 'eachform-devkit', kit.runtime.archive);
      const original = await readFile(archive);
      const tampered = Buffer.from(original);
      const at = Math.floor(tampered.length / 2);
      tampered[at] = (tampered[at] ?? 0) ^ 0xff;
      await writeFile(archive, tampered);
      const before = imagePresent();
      expectRefusal(
        'tampered image archive',
        inApp(app, ['run', '-s', 'eachform:up'], { allowFail: true }),
        /refusing the runtime image archive .* Nothing was loaded into Docker/s,
      );
      if (!before && imagePresent()) throw new Error('the tampered archive reached Docker');
      await writeFile(archive, original);
      checks.push('tampered image archive refused before docker load');

      expectRefusal(
        'Docker daemon unreachable',
        inApp(app, ['run', '-s', 'eachform:up'], {
          allowFail: true,
          env: appEnv({ DOCKER_HOST: `unix://${join(scratch, 'no-docker.sock')}` }),
        }),
        /cannot reach the Docker daemon: .*Start Docker Desktop/s,
      );
      checks.push('Docker daemon unreachable: actionable error');
      // A PATH with node and sh only: no docker.
      const noDocker = join(scratch, 'bin-without-docker');
      await mkdir(noDocker);
      await symlink('/bin/sh', join(noDocker, 'sh'));
      expectRefusal(
        'Docker CLI missing',
        inApp(app, ['run', '-s', 'eachform:up'], {
          allowFail: true,
          npmCli: true,
          env: appEnv({}, `${noDocker}:${dirname(process.execPath)}`),
        }),
        /docker command was not found on PATH\. Install Docker/,
      );
      checks.push('Docker CLI missing: actionable error');

      const squatter: Server = createServer();
      await new Promise<void>((done) => squatter.listen(runtimePort, '127.0.0.1', done));
      try {
        expectRefusal(
          'runtime port in use',
          inApp(app, ['run', '-s', 'eachform:up'], { allowFail: true }),
          new RegExp(`port ${runtimePort} on 127\\.0\\.0\\.1 is already in use`),
        );
      } finally {
        await new Promise((done) => squatter.close(done));
      }
      if (!before && imagePresent()) throw new Error('a refused eachform:up loaded the image');
      checks.push('runtime port in use: actionable error, nothing loaded');
      // Start the measured path from a clean checkout state.
      await rm(join(app, '.eachform'), { recursive: true, force: true });
    });

    // --- Developer: start the runtime and the host ---------------------------------------------
    await phase('npm run eachform:up', true, () => {
      upOutput = inApp(app, ['run', '-s', 'eachform:up']).output;
    });
    await phase('npm start (build client, host listening)', true, async () => {
      const host = spawn('npm', ['start'], {
        cwd: app,
        env: appEnv(hostPort === 3310 ? {} : { PORT: String(hostPort) }),
        stdio: ['ignore', 'inherit', 'inherit'],
        detached: true,
      });
      children.push(host);
      await waitFor(`${appOrigin}/`, host, 'host');
    });
    await phase('smoke (Chromium, 7 checks)', false, () => {
      smokeOutput = inApp(app, ['run', '-s', 'smoke'], {
        env: appEnv({ APP_ORIGIN: appOrigin, RUNTIME_ORIGIN: runtimeOrigin }),
      }).output;
    });

    // --- Harness-only checks -------------------------------------------------------------------
    await phase('typecheck (installed .d.ts, skipLibCheck false)', false, () =>
      inApp(app, ['run', '-s', 'typecheck']),
    );
    await phase('state files and idempotent re-run', false, async () => {
      const modes = {
        '.eachform': await mode(join(app, '.eachform')),
        '.eachform/dev.env': await mode(join(app, '.eachform/dev.env')),
        '.eachform/runtime-key': await mode(join(app, '.eachform/runtime-key')),
        '.eachform/runtime.env': await mode(join(app, '.eachform/runtime.env')),
      };
      if (Object.values(modes).some((m) => m !== '700' && m !== '600')) {
        throw new Error(`state file modes: ${JSON.stringify(modes)}`);
      }
      const devEnv = await readFile(join(app, '.eachform/dev.env'), 'utf8');
      const secret = /^EACHFORM_RUNTIME_SECRET=(.+)$/m.exec(devEnv)?.[1] ?? '';
      if (secret.length !== 64 || upOutput.includes(secret))
        throw new Error('the dev key was printed or is malformed');
      checks.push(`state files private (${JSON.stringify(modes)}); the key is never printed`);
      const again = inApp(app, ['run', '-s', 'eachform:up']).output;
      if (!/already running with the same pins and config/.test(again) || again.includes(secret)) {
        throw new Error('a second eachform:up did not report the running runtime');
      }
      checks.push('second eachform:up: already running, exit 0');
      inApp(app, ['exec', '--offline', '--', 'eachform', 'dev', 'status']);
      checks.push('eachform dev status: healthy');
    });
    for (const child of children) if (child.pid !== undefined) process.kill(-child.pid, 'SIGTERM');
    children.length = 0;
    await phase('npm run eachform:down and cleanup check', false, async () => {
      inApp(app, ['run', '-s', 'eachform:down']);
      const label = `label=dev.eachform.app=${await realpath(app)}`;
      const left = docker(['ps', '--all', '--filter', label, '--format', '{{.Names}}']).stdout;
      if (left !== '') throw new Error(`containers left after eachform:down: ${left}`);
      if (!(await portFree(runtimePort)))
        throw new Error(`port ${runtimePort} still in use after eachform:down`);
      checks.push('eachform:down: container removed, runtime port free');
    });
  } finally {
    for (const child of children) if (child.pid !== undefined) process.kill(-child.pid, 'SIGTERM');
    // Best effort after a failure: never leave a container behind.
    const label = `label=dev.eachform.app=${await realpath(app).catch(() => app)}`;
    for (const name of docker([
      'ps',
      '--all',
      '--filter',
      label,
      '--format',
      '{{.Names}}',
    ]).stdout.split('\n')) {
      if (name !== '') docker(['rm', '--force', name]);
    }
    if (!keep) await rm(scratch, { recursive: true, force: true });
    else console.log(`kept ${scratch}`);
  }

  const smoke = /^\{"smoke":"passed".*$/m.exec(smokeOutput)?.[0];
  const results: { check: string; ms: number }[] =
    smoke === undefined ? [] : JSON.parse(smoke).results;
  const firstPanelCheck = results[0]?.ms ?? 0;
  const developerMs = phases.filter((p) => p.developer).reduce((sum, p) => sum + p.ms, 0);
  const report = {
    mode: cold ? 'cold' : 'prepared',
    kit: prebuiltKit === undefined ? 'built' : 'prebuilt',
    timeToFirstPanelMs: developerMs + firstPanelCheck,
    phases,
    eachformUpSteps: upSteps(upOutput),
    firstPanelCheckMs: firstPanelCheck,
    smoke: results,
    checks,
  };
  await writeFile(join(state, `last-${report.mode}.json`), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
}

await main();
