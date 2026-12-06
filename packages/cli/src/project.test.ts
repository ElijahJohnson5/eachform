// eachform.json loading, the dispatcher's defaults from it, and `init`'s dry run and apply.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run, withProjectDefaults } from './cli.ts';
import type { CliIo } from './cli.ts';
import { COMMANDS } from './command-table.ts';
import { readDevSettings } from './dev-project.ts';
import { DEVKIT_MANIFEST } from './devkit-manifest.ts';
import { CliError } from './errors.ts';
import type { CommandSpec } from './flags.ts';
import { RESOLVE_USER_TODO } from './init-templates.ts';
import {
  PROJECT_KEYS,
  loadProject,
  parseProject,
  projectPaths,
  requireProject,
  updateProject,
} from './project.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'e7b-project-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const spec = (name: string): CommandSpec => {
  const found = COMMANDS[name];
  if (found === undefined) throw new Error(name);
  return found;
};

function nextApp(): void {
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ name: 'shop', dependencies: { next: '16.0.0', react: '19.0.0' } }),
  );
  writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
  mkdirSync(join(dir, 'src', 'app'), { recursive: true });
}

async function init(
  argv: readonly string[],
  confirm?: boolean,
): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    env: {},
    home: dir,
    cwd: dir,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    sleep: async () => {},
    now: () => 0,
    readStdin: async () => '',
    ...(confirm === undefined ? {} : { confirm: async () => confirm }),
  };
  const code = await run(['init', ...argv], io);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

function codeOf(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return error instanceof CliError ? error.code : 'not a CliError';
  }
  return undefined;
}

describe('eachform.json', () => {
  it('parses every setting and applies the path defaults', () => {
    const file = parseProject(
      JSON.stringify({
        $schema: './node_modules/@eachform/cli/eachform.schema.json',
        app: 'fieldservice',
        environment: 'development',
        apiUrl: 'https://control.example',
        origin: 'http://localhost:3000',
        server: 'src/server/eachform.ts',
        conditions: ['@eachform/source'],
        exports: { contract: 'eachform/c.json' },
        dev: { fixtures: ['demo'], runtimePort: 7200, tenant: 'acme', studioPath: '/studio' },
      }),
    );
    expect(file).toMatchObject({ app: 'fieldservice', dev: { runtimePort: 7200, tenant: 'acme' } });
    const paths = projectPaths({ root: '/app', path: '/app/eachform.json', file });
    expect(paths).toEqual({
      server: '/app/src/server/eachform.ts',
      contract: '/app/eachform/c.json',
      catalog: '/app/eachform/catalog.json',
      previews: '/app/eachform/previews',
    });
  });

  it('rejects unknown settings, bad values and paths outside the app (EF0202)', () => {
    expect(codeOf(() => parseProject('{"app":"fieldservice","colour":1}'))).toBe('EF0202');
    expect(codeOf(() => parseProject('{"app":"Not A Slug"}'))).toBe('EF0202');
    expect(codeOf(() => parseProject('{"server":"../elsewhere.ts"}'))).toBe('EF0202');
    expect(codeOf(() => parseProject('{"server":"/etc/passwd"}'))).toBe('EF0202');
    expect(codeOf(() => parseProject('{"apiUrl":"ftp://x"}'))).toBe('EF0202');
    expect(codeOf(() => parseProject('not json'))).toBe('EF0202');
    expect(codeOf(() => parseProject('{"dev":{"runtimePort":80}}'))).toBe('EF0202');
  });

  it('is found from a subdirectory, and its absence is EF0201', () => {
    writeFileSync(join(dir, 'eachform.json'), '{"app":"fieldservice"}');
    mkdirSync(join(dir, 'src', 'deep'), { recursive: true });
    expect(loadProject(join(dir, 'src', 'deep'))?.root).toBe(dir);
    const empty = mkdtempSync(join(tmpdir(), 'e7b-none-'));
    try {
      expect(codeOf(() => requireProject(empty))).toBe('EF0201');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('keeps the other settings when updated', () => {
    writeFileSync(join(dir, 'eachform.json'), '{"server":"src/x.ts","dev":{"tenant":"acme"}}');
    updateProject(dir, { app: 'fieldservice', environment: 'staging' });
    expect(JSON.parse(readFileSync(join(dir, 'eachform.json'), 'utf8'))).toEqual({
      $schema: './node_modules/@eachform/cli/eachform.schema.json',
      app: 'fieldservice',
      environment: 'staging',
      server: 'src/x.ts',
      dev: { tenant: 'acme' },
    });
  });
});

const withServer = (value: unknown): string => JSON.stringify({ server: value });

describe('server as a command', () => {
  it('parses the command form and keeps it when the file is rewritten', () => {
    const command = {
      command: ['cargo', 'run', '-q', '-p', 'management', '--bin', 'eachform-describe'],
      cwd: '.',
      env: { EACHFORM_CONSOLE_FEATURES: 'true' },
      timeoutMs: 600_000,
    };
    const file = parseProject(withServer(command));
    expect(file.server).toEqual(command);
    expect(projectPaths({ root: '/app', path: '/app/eachform.json', file }).server).toBeUndefined();
    writeFileSync(join(dir, 'eachform.json'), withServer(command));
    updateProject(dir, { app: 'console' });
    expect(JSON.parse(readFileSync(join(dir, 'eachform.json'), 'utf8')).server).toEqual(command);
  });

  it.each([
    ['an empty command', { command: [] }],
    ['a shell string', { command: 'cargo run --bin eachform-describe' }],
    ['an empty program', { command: [''] }],
    ['a non-string argument', { command: ['cargo', 1] }],
    ['an unknown member', { command: ['x'], shell: true }],
    ['a cwd outside the app', { command: ['x'], cwd: '../elsewhere' }],
    ['a bad variable name', { command: ['x'], env: { 'NOT-A-NAME': '1' } }],
    ['a non-string variable', { command: ['x'], env: { A: 1 } }],
    ['too short a timeout', { command: ['x'], timeoutMs: 10 }],
    ['too long a timeout', { command: ['x'], timeoutMs: 3_600_000 }],
    ['neither path nor command', 7],
  ])('refuses %s (EF0202)', (_, value) => {
    expect(codeOf(() => parseProject(withServer(value)))).toBe('EF0202');
  });

  it('matches eachform.schema.json', () => {
    const schema = JSON.parse(
      readFileSync(new URL('../eachform.schema.json', import.meta.url), 'utf8'),
    );
    expect(Object.keys(schema.properties).toSorted()).toEqual([...PROJECT_KEYS.top].toSorted());
    expect(Object.keys(schema.$defs.serverCommand.properties).toSorted()).toEqual(
      [...PROJECT_KEYS.command].toSorted(),
    );
  });

  it('makes init plan no TS server module, route or packages', async () => {
    nextApp();
    writeFileSync(join(dir, 'eachform.json'), withServer({ command: ['./describe'] }));
    const result = await init([]);
    expect(result.code).toBe(0);
    expect(result.out).not.toContain('server.ts');
    expect(result.out).not.toContain('route.ts');
    expect(result.out).not.toContain('pnpm add');
  });
});

describe('defaults from the project', () => {
  const project = {
    root: '/app',
    path: '/app/eachform.json',
    file: { app: 'fieldservice', environment: 'development', exports: { catalog: 'c.json' } },
  };

  it('fills --app/--env from the environment, then the file; flags win', () => {
    expect(withProjectDefaults('features', spec('features'), {}, project, {})).toMatchObject({
      app: 'fieldservice',
      env: 'development',
    });
    expect(
      withProjectDefaults('features', spec('features'), {}, project, {
        EACHFORM_APP: 'other',
        EACHFORM_ENVIRONMENT: 'staging',
      }),
    ).toMatchObject({ app: 'other', env: 'staging' });
    expect(
      withProjectDefaults('features', spec('features'), { env: 'prod' }, project, {
        EACHFORM_ENVIRONMENT: 'staging',
      }),
    ).toMatchObject({ app: 'fieldservice', env: 'prod' });
  });

  it('fills plan check paths, and only flags the command takes', () => {
    expect(withProjectDefaults('plan check', spec('plan check'), {}, project, {})).toEqual({
      catalog: '/app/c.json',
      contract: '/app/eachform/contract.json',
    });
    expect(withProjectDefaults('logout', spec('logout'), {}, project, {})).toEqual({});
  });
});

describe('init', () => {
  const route = 'src/app/api/eachform/[...eachform]/route.ts';

  it('lists the files and writes nothing by default', async () => {
    nextApp();
    const result = await init([]);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Next.js App Router app (pnpm, routes in src/app/)');
    expect(result.out).toContain(`+ ${route}`);
    expect(result.out).toContain('+ src/eachform/server.ts');
    expect(result.out).toContain('pnpm add @eachform/server @eachform/react server-only');
    expect(result.out).toContain('Nothing was written');
    expect(existsSync(join(dir, 'eachform.json'))).toBe(false);
    expect(existsSync(join(dir, route))).toBe(false);
  });

  it('writes one route, the server module and eachform.json with --apply', async () => {
    nextApp();
    const result = await init(['--apply', '--app', 'shop', '--env', 'development']);
    expect(result.code).toBe(0);
    expect(readFileSync(join(dir, route), 'utf8')).toContain(
      'export const POST = eachform.handler;',
    );
    const server = readFileSync(join(dir, 'src/eachform/server.ts'), 'utf8');
    expect(server).toContain("import 'server-only';");
    expect(server).toContain(RESOLVE_USER_TODO);
    expect(server).toContain('canPublish');
    expect(JSON.parse(readFileSync(join(dir, 'eachform.json'), 'utf8'))).toMatchObject({
      app: 'shop',
      environment: 'development',
      server: 'src/eachform/server.ts',
    });
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.eachform/');
    // Running it again changes nothing, and leaves the server module (now yours) alone.
    const again = await init(['--apply']);
    expect(again.code).toBe(0);
    expect(again.out).toContain(`= ${route}`);
    expect(again.out).not.toContain('src/eachform/server.ts  ');
  });

  it('never replaces a changed file without a yes', async () => {
    nextApp();
    await init(['--apply']);
    const path = join(dir, route);
    writeFileSync(path, 'mine');
    const refused = await init(['--apply'], false);
    expect(readFileSync(path, 'utf8')).toBe('mine');
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/^error\[EF0003\]: kept src\/app/u);
    const accepted = await init(['--apply'], true);
    expect(accepted.code).toBe(0);
    expect(readFileSync(path, 'utf8')).toContain('eachform.handler');
  });

  it('keeps settings already in eachform.json', async () => {
    nextApp();
    writeFileSync(join(dir, 'eachform.json'), '{"app":"linked","server":"src/mine.ts"}');
    await init(['--apply', '--app', 'other']);
    expect(JSON.parse(readFileSync(join(dir, 'eachform.json'), 'utf8'))).toMatchObject({
      app: 'linked',
      server: 'src/mine.ts',
    });
  });
});

describe('dev settings from eachform.json', () => {
  it('finds the kit from --kit, dev.kit, $EACHFORM_DEVKIT or ./eachform-devkit (else EF0401)', async () => {
    writeFileSync(join(dir, 'eachform.json'), '{"app":"shop","environment":"development"}');
    await expect(readDevSettings(dir, {})).rejects.toMatchObject({ code: 'EF0401' });
    mkdirSync(join(dir, 'eachform-devkit'));
    writeFileSync(join(dir, 'eachform-devkit', DEVKIT_MANIFEST), '{}');
    const found = await readDevSettings(dir, {});
    expect(found.config.kit).toBe('eachform-devkit');
    expect(found.generate).toMatchObject({ appId: 'shop', environment: 'development' });
    expect((await readDevSettings(dir, { EACHFORM_DEVKIT: '/kits/a' }, '/kits/b')).config.kit).toBe(
      '/kits/b',
    );
  });

  it('reads eachform.dev.json when there is no eachform.json', async () => {
    writeFileSync(
      join(dir, 'eachform.dev.json'),
      JSON.stringify({
        kit: 'k',
        config: 'eachform.local.json',
        fixtures: [],
        runtimePort: 7300,
        appOrigin: 'http://localhost:3000',
      }),
    );
    const legacy = await readDevSettings(dir, {});
    expect([legacy.source, legacy.config.runtimePort]).toEqual(['legacy', 7300]);
  });
});
