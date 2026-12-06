// `eachform doctor`: the codes of each failing check (with a fake probe of the server module),
// a green run, and one real probe of a server module in a child process.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { digestJson } from '@eachform/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { run } from './cli.ts';
import type { CliIo } from './cli.ts';
import type { Finding } from './doctor-finding.ts';
import { writeExport } from './exports.ts';
import { serverModule } from './init-templates.ts';
import type { ProbeRequest, ProbeResult } from './probe.ts';

const ROUTE = 'src/app/api/eachform/[...eachform]/route.ts';
const contract = { protocol: 1, appId: 'shop', environment: 'development', slots: {} };
const catalog = { catalogVersion: 1, appId: 'shop', diagnostics: [] };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'e7b-doctor-'));
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      dependencies: { next: '16.0.0', '@eachform/server': '1', '@eachform/react': '1' },
    }),
  );
  writeFileSync(
    join(dir, 'eachform.json'),
    JSON.stringify({ app: 'shop', environment: 'development', origin: 'http://localhost:3000' }),
  );
  for (const name of ['server', 'react']) {
    mkdirSync(join(dir, 'node_modules', '@eachform', name), { recursive: true });
    writeFileSync(
      join(dir, 'node_modules', '@eachform', name, 'package.json'),
      JSON.stringify({ name: `@eachform/${name}`, version: '0.4.0' }),
    );
  }
  mkdirSync(dirname(join(dir, ROUTE)), { recursive: true });
  writeFileSync(join(dir, ROUTE), 'export const GET = eachform.handler;\n');
  mkdirSync(join(dir, 'src', 'eachform'), { recursive: true });
  writeFileSync(
    join(dir, 'src', 'eachform', 'server.ts'),
    serverModule().replace(/\/\/ TODO\(eachform\)[^\n]*\n/u, ''),
  );
  writeExport(join(dir, 'eachform', 'contract.json'), { digest: '', document: contract });
  writeExport(join(dir, 'eachform', 'catalog.json'), { digest: '', document: catalog });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Loaded = Extract<ProbeResult, { ok: true }>;

function loaded(
  overrides: Partial<Loaded> = {},
  registrations: Record<string, string[]> = {},
): Loaded {
  return {
    ok: true,
    exportName: 'eachform',
    description: {
      appId: 'shop',
      environment: 'development',
      basePath: '/api/eachform',
      resolver: 'resolveUser',
      origins: ['http://localhost:3000'],
      runtime: true,
      storage: false,
      audit: false,
      installationIndex: false,
      guardFleet: [],
      studio: { enabled: true, custom: false, environment: true },
      registrations: { slots: ['shop.sidebar'], ...registrations },
    },
    warnings: [],
    contract: { digest: digestJson(contract), document: contract },
    catalog: { digest: digestJson(catalog), document: catalog, diagnostics: [] },
    users: [
      { name: 'anonymous', outcome: 'none' },
      { name: 'signed-in', outcome: 'user', tenantId: 'acme', actorId: 'u1', roles: ['admin'] },
    ],
    health: { reachable: true, healthy: true, detail: 'state ready' },
    ...overrides,
  };
}

async function doctor(
  probe: (request: ProbeRequest) => Promise<ProbeResult>,
  argv: readonly string[] = ['--offline', '--header', 'cookie: s=1', '--json'],
): Promise<{ code: number; checks: Finding[]; err: string; requests: ProbeRequest[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const requests: ProbeRequest[] = [];
  const io: CliIo = {
    env: {},
    home: dir,
    cwd: dir,
    stdout: (line) => out.push(line),
    stderr: (line) => err.push(line),
    sleep: async () => {},
    now: () => 0,
    readStdin: async () => '',
    probe: async (request) => {
      requests.push(request);
      return probe(request);
    },
  };
  // The app is not running in these tests: no origin to call.
  const code = await run(['doctor', ...argv], io);
  const report: unknown = out.length > 0 ? JSON.parse(out.join('\n')) : { checks: [] };
  const checks: unknown = Reflect.get(Object(report), 'checks');
  return {
    code,
    checks: Array.isArray(checks) ? checks : [],
    err: err.join('\n'),
    requests,
  };
}

/** A client module with a host components map of `entries`. */
const components = (entries: string): string =>
  `'use client';\nexport const components = { ${entries} };\n`;

const codes = (checks: readonly Finding[]): string[] =>
  checks
    .filter((check) => check.status === 'fail' || check.status === 'warn')
    .map((check) => check.code ?? '?');

describe('doctor', () => {
  beforeEach(() => {
    // Keep fetches to the app origin from leaving the test.
    vi.stubGlobal('fetch', () => Promise.reject(new Error('connect ECONNREFUSED')));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is green for a complete Level 1 integration and asks resolveUser about both requests', async () => {
    const result = await doctor(async () => loaded());
    expect(codes(result.checks)).toEqual(['EF0131']); // the app is not running: a warning
    expect(result.code).toBe(0);
    expect(result.requests[0]?.users).toEqual([
      { name: 'anonymous', headers: {} },
      { name: 'signed-in', headers: { cookie: 's=1' } },
    ]);
    expect(result.checks.find((check) => check.id === 'control plane')?.status).toBe('skip');
  });

  it('fails with the code of each problem and exits 1', async () => {
    writeFileSync(
      join(dir, 'src', 'eachform', 'server.ts'),
      serverModule().replace("import 'server-only';\n", ''),
    );
    const result = await doctor(async () =>
      loaded({
        description: { ...loaded().description, runtime: false, origins: [] },
        users: [
          { name: 'anonymous', outcome: 'user', tenantId: 'acme' },
          { name: 'signed-in', outcome: 'none' },
        ],
        contract: { digest: 'x', document: { ...contract, slots: { other: {} } } },
      }),
    );
    expect(result.code).toBe(1);
    expect(codes(result.checks)).toEqual(
      expect.arrayContaining([
        'EF0123',
        'EF0101',
        'EF0102',
        'EF0103',
        'EF0140',
        'EF0150',
        'EF0170',
      ]),
    );
    expect(JSON.parse(result.err)).toMatchObject({ error: { code: 'EF0123' } });
  });

  it('reports a module that does not load (EF0121) and a missing one (EF0120)', async () => {
    const broken = await doctor(async () => ({ ok: false, stage: 'load', error: 'SyntaxError' }));
    expect(codes(broken.checks)).toContain('EF0121');
    rmSync(join(dir, 'src', 'eachform', 'server.ts'));
    const missing = await doctor(async () => loaded());
    expect(codes(missing.checks)).toContain('EF0120');
    expect(missing.requests).toEqual([]);
  });

  it('runs the storage and audit checks only for the levels the registrations enable', async () => {
    const level1 = await doctor(async () => loaded());
    expect(level1.checks.map((check) => check.id)).not.toContain('storage');
    const level3 = await doctor(async () =>
      loaded({}, { pageSurfaces: ['job.page'], actions: ['jobs.note'] }),
    );
    expect(codes(level3.checks)).toEqual(expect.arrayContaining(['EF0190', 'EF0191']));
  });

  it('flags separate route files, client imports of the server and an unconfigured Studio', async () => {
    rmSync(join(dir, 'src', 'app', 'api', 'eachform', '[...eachform]'), { recursive: true });
    mkdirSync(join(dir, 'src', 'app', 'api', 'eachform', 'slots'), { recursive: true });
    writeFileSync(join(dir, 'src', 'app', 'api', 'eachform', 'slots', 'route.ts'), '');
    writeFileSync(
      join(dir, 'src', 'app', 'widget.tsx'),
      "'use client';\nimport { eachform } from '../eachform/server';\n",
    );
    const result = await doctor(async () =>
      loaded({
        description: {
          ...loaded().description,
          studio: { enabled: true, custom: false, environment: false },
        },
      }),
    );
    expect(codes(result.checks)).toEqual(expect.arrayContaining(['EF0130', 'EF0122', 'EF0180']));
  });

  it('warns about a components map without Summary (EF0154) until it maps one', async () => {
    const map = join(dir, 'src', 'ui', 'components.tsx');
    mkdirSync(dirname(map), { recursive: true });
    writeFileSync(map, components('List: MyList, ListItem: MyRow'));
    const without = await doctor(async () => loaded());
    expect(codes(without.checks)).toContain('EF0154');
    expect(without.checks.find((check) => check.id === 'summary')?.detail).toContain(
      'src/ui/components.tsx',
    );
    writeFileSync(map, components('List: MyList, ListItem: MyRow, Summary: MySummary'));
    const mapped = await doctor(async () => loaded());
    expect(codes(mapped.checks)).not.toContain('EF0154');
    // Summary is built in: it is never an unmapped catalog component (EF0152).
    const catalogUsesIt = await doctor(async () => loaded({}, { components: ['Summary'] }));
    expect(codes(catalogUsesIt.checks)).not.toContain('EF0152');
  });

  it('warns about a components map without Board (EF0157) until it maps one', async () => {
    const map = join(dir, 'src', 'ui', 'components.tsx');
    mkdirSync(dirname(map), { recursive: true });
    writeFileSync(map, components('List: MyList, ListItem: MyRow, Summary: MySummary'));
    const without = await doctor(async () => loaded());
    expect(codes(without.checks)).toContain('EF0157');
    expect(without.checks.find((check) => check.id === 'board')?.detail).toContain(
      'src/ui/components.tsx',
    );
    writeFileSync(
      map,
      components('List: MyList, ListItem: MyRow, Summary: MySummary, Board: MyBoard'),
    );
    const mapped = await doctor(async () => loaded());
    expect(codes(mapped.checks)).not.toContain('EF0157');
    // Board is built in: it is never an unmapped catalog component (EF0152).
    const catalogUsesIt = await doctor(async () => loaded({}, { components: ['Board'] }));
    expect(codes(catalogUsesIt.checks)).not.toContain('EF0152');
  });

  it('leaves region blocks to the host, and fails on the removed experimental regions entry (EF0158)', async () => {
    // A block is a registered component the host renders through a region's `blocks`.
    const blocks = await doctor(async () =>
      loaded({}, { components: ['jobChecklist'], blocks: ['jobChecklist'] }),
    );
    expect(codes(blocks.checks)).not.toContain('EF0152');
    const page = join(dir, 'src', 'app', 'job.tsx');
    mkdirSync(dirname(page), { recursive: true });
    writeFileSync(
      page,
      "import { EachformRegion } from '@eachform/react/regions-experimental';\nexport { EachformRegion };\n",
    );
    const experimental = await doctor(async () => loaded());
    expect(codes(experimental.checks)).toContain('EF0158');
    expect(experimental.code).toBe(1);
    expect(experimental.checks.find((check) => check.id === 'regions')?.detail).toContain(
      'src/app/job.tsx',
    );
  });

  it('warns when a menu is not rendered from its profile or misses feature pages (EF0159)', async () => {
    const menus = { menus: ['app.navigation'], menuPages: [], navigablePages: ['custom.page'] };
    const unwired = await doctor(async () => loaded({}, menus));
    const found = unwired.checks.filter((check) => check.id === 'navigation');
    expect(found.map((check) => check.detail)).toEqual([
      "app.navigation is registered but no file calls resolveNavigation: a tenant's menu profile would never show",
      "feature pages of custom.page are in no menu's pages: a menu profile cannot place them",
    ]);
    const layout = join(dir, 'src', 'app', 'layout.tsx');
    mkdirSync(dirname(layout), { recursive: true });
    writeFileSync(layout, 'export const menu = eachform.resolveNavigation(context);\n');
    const wired = await doctor(async () => loaded({}, { ...menus, menuPages: ['custom.page'] }));
    expect(wired.checks.find((check) => check.id === 'navigation')).toMatchObject({
      status: 'ok',
      detail: 'app.navigation rendered from resolveNavigation in src/app/layout.tsx',
    });
    const none = await doctor(async () => loaded());
    expect(none.checks.some((check) => check.id === 'navigation')).toBe(false);
  });
});

async function runCheck(
  argv: readonly string[],
  result: Loaded,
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
    probe: async () => result,
  };
  const code = await run(['check', ...argv], io);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('check', () => {
  const slot = { version: '1.0.0', description: 'Sidebar.', context: { type: 'object' } };
  const withSlot = (version: string, context: unknown): Loaded => {
    const document = { ...contract, slots: { 'shop.sidebar': { ...slot, version, context } } };
    return loaded({ contract: { digest: digestJson(document), document } });
  };

  it('exits 0 in sync, 1 on drift (EF0501), and --write updates the files', async () => {
    expect((await runCheck([], loaded())).code).toBe(0);
    const drift = await runCheck([], withSlot('1.0.0', { type: 'object' }));
    expect(drift.code).toBe(1);
    expect(drift.out).toContain('DRIFT  contract');
    expect(drift.err).toMatch(/^error\[EF0501\]/u);
    const written = await runCheck(['--write'], withSlot('1.0.0', { type: 'object' }));
    expect(written.code).toBe(0);
    expect(written.out).toContain('wrote eachform/contract.json');
    expect((await runCheck([], withSlot('1.0.0', { type: 'object' }))).code).toBe(0);
  });

  it('classifies a candidate: compatible 0, incompatible 1, needs review 2', async () => {
    await runCheck(['--write'], withSlot('1.0.0', { type: 'object' }));
    expect((await runCheck(['--candidate'], withSlot('1.0.0', { type: 'object' }))).code).toBe(0);
    const removed = await runCheck(['--candidate'], loaded());
    expect([removed.code, removed.err.split('\n')[0]]).toEqual([
      1,
      'error[EF0502]: the contract change is incompatible',
    ]);
    const versioned = await runCheck(['--candidate'], withSlot('2.0.0', { type: 'string' }));
    expect(versioned.code).toBe(2);
    expect(versioned.err).toMatch(/^error\[EF0503\]: the contract change needs review/u);
  });
});

describe('doctor with a real server module', () => {
  const packages = fileURLToPath(new URL('../../', import.meta.url));

  it('loads the module in a child process and asks resolveUser', async () => {
    for (const name of [
      'EACHFORM_RUNTIME_URL',
      'EACHFORM_STUDIO_URL',
      'EACHFORM_APP',
      'EACHFORM_ENVIRONMENT',
    ]) {
      vi.stubEnv(name, '');
    }
    try {
      rmSync(join(dir, 'node_modules', '@eachform', 'server'), { recursive: true });
      symlinkSync(join(packages, 'server-sdk'), join(dir, 'node_modules', '@eachform', 'server'));
      writeFileSync(
        join(dir, 'eachform.json'),
        JSON.stringify({
          app: 'shop',
          environment: 'development',
          origin: 'http://localhost:3000',
          conditions: ['@eachform/source'],
        }),
      );
      writeFileSync(
        join(dir, 'src', 'eachform', 'server.ts'),
        serverModule().replace(
          /resolveUser: async \(request\) => \{[\s\S]*?return null;\n {2}\},/u,
          "resolveUser: async (request) => {\n    const tenant = request.headers.get('x-tenant');\n    return tenant ? { tenantId: tenant, id: 'u1', role: 'admin' } : null;\n  },",
        ),
      );
      const out: string[] = [];
      const io: CliIo = {
        env: {},
        home: dir,
        cwd: dir,
        stdout: (line) => out.push(line),
        stderr: () => undefined,
        sleep: async () => {},
        now: () => 0,
        readStdin: async () => '',
      };
      await run(['doctor', '--offline', '--json', '--header', 'x-tenant: acme'], io);
      const checks: Finding[] = Object(JSON.parse(out.join('\n'))).checks;
      const details = checks.map((check) => `${check.status} ${check.id}: ${check.detail}`);
      expect(details).toContain('ok resolveUser: a request without credentials gets no user');
      expect(details).toContain(
        'ok resolveUser: the signed-in request is tenant acme, user u1 (admin)',
      );
      expect(details).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^ok server module: exports eachform \(shop\/development\)/u),
        ]),
      );
      // The committed exports in this test are not the module's: drift is found.
      expect(codes(checks)).toEqual(expect.arrayContaining(['EF0150', 'EF0151']));
    } finally {
      vi.unstubAllEnvs();
    }
  }, 30_000);
});
