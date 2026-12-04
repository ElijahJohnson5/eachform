// M2 Level 1 onboarding smoke (`mise run onboarding:smoke`, docs/phase0/m2-sdk-onboarding-trial.md).
//
// Packs @eachform/{protocol,server,react,cli} from the workspace, checks the tarballs as a registry
// would serve them, copies examples/independent-host to a fresh directory outside the repository,
// installs the tarballs there with plain npm (no workspace, no repo environment), and runs the app
// against the eachform-runtime sidecar in local mode with a digest-pinned installation config.
// The smoke test then asserts the Level 1 panel in Chromium.
//
// Environment:
//   ONBOARDING_COLD=1            empty npm cache (default: target/onboarding-smoke/npm-cache)
//   ONBOARDING_KEEP=1            keep the app directory after the run
//   ONBOARDING_HOST_PORT         default 3310
//   ONBOARDING_RUNTIME_PORT      default 7310
//   EACHFORM_RUNTIME_BIN         prebuilt runtime binary (default: cargo build, then target/debug)
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const template = join(repo, 'examples/independent-host');
const fixture = join(repo, 'infra/runtime/example/features/inspection-panel-demo');
const state = join(repo, 'target/onboarding-smoke');
const cold = process.env['ONBOARDING_COLD'] === '1';
const keep = process.env['ONBOARDING_KEEP'] === '1';
const hostPort = Number(process.env['ONBOARDING_HOST_PORT'] ?? 3310);
const runtimePort = Number(process.env['ONBOARDING_RUNTIME_PORT'] ?? 7310);
const appOrigin = `http://127.0.0.1:${hostPort}`;
const runtimeOrigin = `http://127.0.0.1:${runtimePort}`;

/** Workspace package directory → tarball name prefix. */
const PACKAGES = {
  protocol: 'eachform-protocol',
  'server-sdk': 'eachform-server',
  'react-sdk': 'eachform-react',
  cli: 'eachform-cli',
} as const;

const phases: { phase: string; ms: number }[] = [];
const started = performance.now();
const children: ChildProcess[] = [];

async function phase<T>(name: string, body: () => Promise<T> | T): Promise<T> {
  const t0 = performance.now();
  console.log(`--- ${name}`);
  const result = await body();
  phases.push({ phase: name, ms: Math.round(performance.now() - t0) });
  return result;
}

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  quiet = false,
): void {
  execFileSync(command, args, {
    cwd,
    env,
    stdio: ['ignore', quiet ? 'ignore' : 'inherit', 'inherit'],
  });
}

/** The outside app sees none of the repository's environment (.env, mise): only these. */
function appEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const passthrough = ['HOME', 'LANG', 'TMPDIR', 'PLAYWRIGHT_BROWSERS_PATH'] as const;
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
    ...Object.fromEntries(
      passthrough.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])),
    ),
    ...extra,
  };
}

/** A listener answers on 127.0.0.1:port. A probe without an answer (no RST) counts as free. */
async function portInUse(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port, timeout: 1000 });
    const finish = (inUse: boolean): void => {
      socket.destroy();
      done(inUse);
    };
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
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

function start(
  name: string,
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'inherit', 'inherit'] });
  children.push(child);
  child.on('exit', (code, signal) => {
    if (code !== null && code !== 0) console.error(`${name} exited with ${code}`);
    else if (signal !== null && signal !== 'SIGTERM') console.error(`${name} killed by ${signal}`);
  });
  return child;
}

// --- Build and pack ------------------------------------------------------------------------------

async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

const OUTPUT = /^(.*)\.(js|d\.ts)(\.map)?$/;

async function sourceExists(base: string): Promise<boolean> {
  const found = await Promise.all(
    ['.ts', '.tsx'].map((ext) =>
      stat(base + ext).then(
        () => true,
        () => false,
      ),
    ),
  );
  return found.includes(true);
}

/**
 * Deletes build outputs whose source is gone (a renamed or deleted module): `tsc -b` never removes
 * them and `files: ["dist"]` would ship them. Returns what it removed.
 */
async function pruneOrphans(pkg: string): Promise<string[]> {
  const dist = join(repo, 'packages', pkg, 'dist');
  const orphans = await Promise.all(
    (await filesUnder(dist)).map(async (file) => {
      const rel = relative(dist, file);
      const match = OUTPUT.exec(rel);
      if (match === null || rel.startsWith('test/')) return [];
      const source = join(repo, 'packages', pkg, 'src', match[1] ?? '');
      return (await sourceExists(source)) ? [] : [file];
    }),
  );
  await Promise.all(orphans.flat().map((file) => unlink(file)));
  return orphans.flat().map((file) => relative(repo, file));
}

interface PackedManifest {
  readonly name: string;
  readonly exports?: Record<string, Record<string, string>>;
  readonly bin?: Record<string, string>;
  readonly dependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}

/** Checks one tarball as a registry would serve it. Returns the problems found. */
async function verifyTarball(tarball: string, scratch: string): Promise<string[]> {
  const dir = await mkdtemp(join(scratch, 'tarball-'));
  execFileSync('tar', ['-xzf', tarball, '-C', dir]);
  const root = join(dir, 'package');
  const raw = await readFile(join(root, 'package.json'), 'utf8');
  const pkg: PackedManifest = JSON.parse(raw);
  const files = new Set((await filesUnder(root)).map((f) => relative(root, f)));
  const problems: string[] = [];
  const name = pkg.name;
  if (raw.includes('@eachform/source')) problems.push(`${name}: manifest names @eachform/source`);
  for (const field of [
    'dependencies',
    'peerDependencies',
    'optionalDependencies',
    'devDependencies',
  ] as const) {
    for (const [dep, spec] of Object.entries(pkg[field] ?? {})) {
      if (/^(workspace|catalog|link|file):/.test(spec))
        problems.push(`${name}: ${field}.${dep} is ${spec}`);
    }
  }
  const targets = [
    ...Object.values(pkg.exports ?? {}).flatMap((conditions) => Object.values(conditions)),
    ...Object.values(pkg.bin ?? {}),
  ];
  for (const target of targets) {
    if (!files.has(target.replace(/^\.\//, '')))
      problems.push(`${name}: export target ${target} missing`);
  }
  for (const file of files) {
    if (/\.test\.|\.tsbuildinfo$/.test(file)) problems.push(`${name}: ships ${file}`);
  }
  // Every import of every shipped module resolves: relative ones inside the tarball, bare ones
  // to Node builtins, the package itself or a declared dependency or peer.
  const declared = new Set([
    name,
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  const builtins = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
  const modules = await Promise.all(
    [...files]
      .filter((file) => /\.(js|d\.ts)$/.test(file))
      .map(async (file) => [file, await readFile(join(root, file), 'utf8')] as const),
  );
  for (const [file, source] of modules) {
    const specifiers = [
      ...source.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s*['"]([^'"]+)['"]/gm),
    ];
    for (const [, specifier = ''] of specifiers) {
      if (specifier.startsWith('.')) {
        let target = relative(root, resolve(dirname(join(root, file)), specifier));
        // Declarations keep the source specifier (`./x.ts`); TypeScript resolves it to `./x.d.ts`.
        if (file.endsWith('.d.ts')) target = target.replace(/\.(tsx?|js)$/, '.d.ts');
        if (!files.has(target)) problems.push(`${name}: ${file} imports missing ${specifier}`);
      } else if (!builtins.has(specifier)) {
        const bare = specifier.startsWith('@')
          ? specifier.split('/').slice(0, 2).join('/')
          : (specifier.split('/')[0] ?? specifier);
        if (!declared.has(bare)) problems.push(`${name}: ${file} imports undeclared ${specifier}`);
      }
    }
  }
  return problems;
}

// --- Main ----------------------------------------------------------------------------------------

async function main(): Promise<void> {
  for (const port of [hostPort, runtimePort]) {
    // oxlint-disable-next-line no-await-in-loop -- two ports, one by one
    if (await portInUse(port)) throw new Error(`port ${port} is in use; set ONBOARDING_*_PORT`);
  }
  await mkdir(state, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), 'eachform-onboarding-'));
  const app = join(scratch, 'acme-jobs');
  const vendor = join(app, 'vendor');
  const npmCache = cold ? join(scratch, 'npm-cache') : join(state, 'npm-cache');
  console.log(`app: ${app} (${cold ? 'cold: empty npm cache' : `npm cache ${npmCache}`})`);

  try {
    const runtimeBin = await phase('runtime binary', () => {
      const prebuilt = process.env['EACHFORM_RUNTIME_BIN'];
      if (prebuilt) return prebuilt;
      run(
        'cargo',
        ['build', '-q', '-p', 'eachform-runtime', '--bin', 'eachform-runtime', '--locked'],
        repo,
      );
      return join(repo, 'target/debug/eachform-runtime');
    });

    await phase('SDK build and pack', async () => {
      run(
        'pnpm',
        [
          'exec',
          'tsc',
          '-b',
          'packages/server-sdk',
          'packages/react-sdk/tsconfig.lib.json',
          'packages/cli',
        ],
        repo,
      );
      const pruned = (await Promise.all(Object.keys(PACKAGES).map(pruneOrphans))).flat();
      if (pruned.length > 0)
        console.log(`pruned ${pruned.length} orphaned build outputs:\n  ${pruned.join('\n  ')}`);
      await mkdir(vendor, { recursive: true });
      for (const pkg of Object.keys(PACKAGES)) {
        run(
          'pnpm',
          ['-C', `packages/${pkg}`, 'pack', '--pack-destination', vendor],
          repo,
          process.env,
          true,
        );
      }
    });

    await phase('tarball checks', async () => {
      const problems = (
        await Promise.all(
          Object.values(PACKAGES).map((prefix) =>
            verifyTarball(join(vendor, `${prefix}-0.0.0.tgz`), scratch),
          ),
        )
      ).flat();
      if (problems.length > 0) throw new Error(`tarball problems:\n  ${problems.join('\n  ')}`);
    });

    await phase('copy template and fixture', async () => {
      await cp(template, app, {
        recursive: true,
        filter: (source) =>
          !/(^|[/\\])(node_modules|public|vendor)([/\\]|$)|package-lock\.json$/.test(
            relative(template, source),
          ),
      });
      await cp(fixture, join(app, 'eachform/features/inspection-panel-demo'), { recursive: true });
    });

    const npm = (args: string[], extra?: Record<string, string>): void =>
      run('npm', args, app, appEnv(extra));

    await phase('npm install', () =>
      npm(['install', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', npmCache]),
    );
    await phase('typecheck (installed .d.ts, skipLibCheck false)', () =>
      npm(['run', '-s', 'typecheck']),
    );
    await phase('client bundle', () => npm(['run', '-s', 'build']));
    await phase('CLI from its tarball', () =>
      npm(['exec', '--offline', '--', 'eachform', '--version']),
    );
    await phase('export contract and pin runtime config', () => {
      npm(['run', '-s', 'contract']);
      npm(['run', '-s', 'pin']);
    });

    const secret = randomBytes(32).toString('hex');
    await phase('start runtime sidecar', async () => {
      const runtime = start(
        'eachform-runtime',
        runtimeBin,
        [
          'serve',
          '--config',
          join(app, 'eachform/eachform.local.json'),
          '--listen',
          `127.0.0.1:${runtimePort}`,
        ],
        app,
        {
          PATH: '/usr/bin:/bin',
          EACHFORM_RUNTIME_KEYS: `smoke:${secret}`,
          EACHFORM_RUNTIME_LOG: 'warn',
        },
      );
      await waitFor(`${runtimeOrigin}/v1/health`, runtime, 'runtime');
    });

    await phase('start host', async () => {
      const host = start(
        'host',
        process.execPath,
        ['src/server.ts'],
        app,
        appEnv({
          PORT: String(hostPort),
          APP_ORIGIN: appOrigin,
          EACHFORM_RUNTIME_URL: runtimeOrigin,
          EACHFORM_RUNTIME_KEY_ID: 'smoke',
          EACHFORM_RUNTIME_SECRET: secret,
        }),
      );
      await waitFor(`${appOrigin}/`, host, 'host');
    });

    await phase('smoke (Chromium)', () =>
      npm(['run', '-s', 'smoke'], { APP_ORIGIN: appOrigin, RUNTIME_ORIGIN: runtimeOrigin }),
    );
  } finally {
    for (const child of children) child.kill('SIGTERM');
    if (!keep) await rm(scratch, { recursive: true, force: true });
    else console.log(`kept ${scratch}`);
  }

  const total = Math.round(performance.now() - started);
  const report = { mode: cold ? 'cold' : 'prepared', totalMs: total, phases };
  await writeFile(join(state, `last-${report.mode}.json`), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report));
}

await main();
