// Builds and packs the SDK packages (@eachform/{protocol,server,react,authoring,cli}) from the
// workspace and checks each tarball the way a registry would serve it. The CLI depends on
// @eachform/authoring (`eachform plan`), so the kit ships both. Shared by the dev kit
// (`scripts/devkit-pack.ts`) and the onboarding smoke test.
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, unlink } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Workspace package directory → package name and tarball file name. */
export const SDK_PACKAGES = [
  { dir: 'protocol', name: '@eachform/protocol', tarball: 'eachform-protocol-0.0.0.tgz' },
  { dir: 'server-sdk', name: '@eachform/server', tarball: 'eachform-server-0.0.0.tgz' },
  { dir: 'react-sdk', name: '@eachform/react', tarball: 'eachform-react-0.0.0.tgz' },
  { dir: 'authoring', name: '@eachform/authoring', tarball: 'eachform-authoring-0.0.0.tgz' },
  { dir: 'cli', name: '@eachform/cli', tarball: 'eachform-cli-0.0.0.tgz' },
] as const;

export async function filesUnder(dir: string): Promise<string[]> {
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

/** Specifiers of the `import`/`export … from` statements of a module. */
function importsOf(source: string): string[] {
  return [...source.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s*['"]([^'"]+)['"]/gm)].flatMap(
    ([, specifier = '']) => (specifier.includes('${') ? [] : [specifier]),
  );
}

/**
 * Deletes the build outputs of test-only helper modules: a module that imports `vitest` without
 * the package declaring it (a shared test fixture such as authoring's `ops/test-support.ts`), and
 * every module that imports one of those. A `files` exclusion like `!dist/test-*` covers the top
 * level only, so nested helpers would ship and fail to load. Returns what it removed.
 */
async function pruneTestOnly(pkg: string): Promise<string[]> {
  const dist = join(repo, 'packages', pkg, 'dist');
  const manifest: PackedManifest = JSON.parse(
    await readFile(join(repo, 'packages', pkg, 'package.json'), 'utf8'),
  );
  const declared = [
    manifest.dependencies,
    manifest.peerDependencies,
    manifest.optionalDependencies,
  ];
  if (declared.some((deps) => deps?.['vitest'] !== undefined)) return [];
  const modules = new Map<string, string[]>();
  for (const file of await filesUnder(dist)) {
    if (!file.endsWith('.js') || file.endsWith('.test.js')) continue;
    // oxlint-disable-next-line no-await-in-loop -- a few hundred small files
    modules.set(file, importsOf(await readFile(file, 'utf8')));
  }
  const testOnly = new Set(
    [...modules].filter(([, imports]) => imports.includes('vitest')).map(([file]) => file),
  );
  for (let grew = true; grew;) {
    grew = false;
    for (const [file, imports] of modules) {
      if (testOnly.has(file)) continue;
      if (imports.some((s) => s.startsWith('.') && testOnly.has(resolve(dirname(file), s)))) {
        testOnly.add(file);
        grew = true;
      }
    }
  }
  const removed = [...testOnly].flatMap((file) => {
    const base = file.slice(0, -'.js'.length);
    return [`${base}.js`, `${base}.js.map`, `${base}.d.ts`, `${base}.d.ts.map`];
  });
  await Promise.all(removed.map((file) => rm(file, { force: true })));
  return [...testOnly].map((file) => relative(repo, file));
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
    // importsOf skips lines of generated source inside template literals (the CLI's `init`
    // templates write `import { eachform } from '${serverImport}'`).
    for (const specifier of importsOf(source)) {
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

/**
 * Builds the SDKs (`tsc -b`), prunes orphaned outputs, packs the tarballs into `dest` and
 * checks them. Throws on any tarball problem.
 */
export async function packSdks(dest: string, log: (line: string) => void): Promise<void> {
  execFileSync(
    'pnpm',
    [
      'exec',
      'tsc',
      '-b',
      'packages/server-sdk',
      'packages/react-sdk/tsconfig.lib.json',
      'packages/cli',
    ],
    { cwd: repo, stdio: ['ignore', 'inherit', 'inherit'] },
  );
  const pruned = (
    await Promise.all(SDK_PACKAGES.flatMap(({ dir }) => [pruneOrphans(dir), pruneTestOnly(dir)]))
  ).flat();
  if (pruned.length > 0)
    log(`pruned ${pruned.length} orphaned or test-only build outputs:\n  ${pruned.join('\n  ')}`);
  await mkdir(dest, { recursive: true });
  for (const { dir } of SDK_PACKAGES) {
    execFileSync('pnpm', ['-C', `packages/${dir}`, 'pack', '--pack-destination', dest], {
      cwd: repo,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
  }
  const scratch = await mkdtemp(join(dest, '.check-'));
  try {
    const problems = (
      await Promise.all(
        SDK_PACKAGES.map(({ tarball }) => verifyTarball(join(dest, tarball), scratch)),
      )
    ).flat();
    if (problems.length > 0) throw new Error(`tarball problems:\n  ${problems.join('\n  ')}`);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
