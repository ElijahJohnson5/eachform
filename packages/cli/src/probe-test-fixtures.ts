/** Shared fixtures for the command probe's tests (not exported from the package entry). */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The reference app's committed exports, which `mise run refapp:contract-check` keeps current. */
export const REFERENCE_EXPORTS: string = fileURLToPath(
  new URL('../../../apps/reference-field-service/eachform/contracts/', import.meta.url),
);

function reference(name: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(join(REFERENCE_EXPORTS, name), 'utf8'));
  if (typeof parsed !== 'object' || parsed === null) throw new Error(`${name} is not an object`);
  return { ...parsed };
}

function keys(value: unknown): string[] {
  return typeof value === 'object' && value !== null ? Object.keys(value).toSorted() : [];
}

/**
 * A probe answer whose contract and catalog are the reference app's committed exports, described
 * as `@eachform/server` would describe its server.
 */
export function referenceAnswer(): Record<string, unknown> {
  const contract = reference('fieldservice.contract.json');
  const catalog = reference('fieldservice.catalog.json');
  return {
    probeVersion: 1,
    describe: {
      appId: contract['appId'],
      environment: contract['environment'],
      basePath: '/api/eachform',
      resolver: 'resolveUser',
      origins: ['http://localhost:3000'],
      runtime: true,
      storage: true,
      audit: true,
      installationIndex: false,
      guardFleet: [],
      studio: { enabled: true, custom: false, environment: true },
      registrations: {
        slots: keys(contract['slots']),
        resources: keys(contract['resources']),
        actions: keys(contract['actions']),
        hooks: keys(contract['hooks']),
        pageSurfaces: keys(contract['pageSurfaces']),
        components: keys(contract['components']),
        blocks: [],
        menus: ['app.navigation'],
        menuPages: ['custom.page'],
        navigablePages: [],
        permissions: keys(contract['permissions']),
      },
    },
    contract,
    catalog,
    warnings: [],
  };
}

/**
 * A stand-in for a host's probe command, run as `node <script> <mode> <answer.json>`: it prints
 * the answer file (`ok`), or misbehaves as `mode` says.
 */
const SCRIPT = `
import { readFileSync } from 'node:fs';
const [mode, file] = process.argv.slice(2);
const answer = () => readFileSync(file, 'utf8');
switch (mode) {
  case 'ok':
    process.stderr.write('   Compiling management v0.1.0\\n');
    process.stdout.write(answer());
    break;
  case 'pretty':
    process.stdout.write(JSON.stringify(JSON.parse(answer()), null, 2) + '\\n');
    break;
  case 'banner':
    process.stdout.write('Compiling management v0.1.0\\n' + answer());
    break;
  case 'env':
    process.stderr.write(JSON.stringify({
      cwd: process.cwd(),
      fromFile: process.env.FROM_FILE,
      overridden: process.env.OVERRIDDEN,
      fromConfig: process.env.FROM_CONFIG,
      app: process.env.EACHFORM_APP,
      environment: process.env.EACHFORM_ENVIRONMENT,
      version: process.env.EACHFORM_PROBE_VERSION,
    }) + '\\n');
    process.exit(3);
    break;
  case 'fail':
    process.stderr.write('connecting to the database\\nerror: DATABASE_URL is not set\\n');
    process.exit(2);
    break;
  case 'hang':
    process.stdout.write('{');
    setInterval(() => {}, 1000);
    break;
  case 'huge': {
    const chunk = ' '.repeat(1024 * 1024);
    for (let i = 0; i < 9; i += 1) process.stdout.write(chunk);
    break;
  }
  default:
    process.exit(64);
}
`;

/** Writes the stand-in command to `dir`; returns its path. */
export function writeProbeScript(dir: string): string {
  const path = join(dir, 'probe.mjs');
  writeFileSync(path, SCRIPT, 'utf8');
  return path;
}
