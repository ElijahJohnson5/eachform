// `check` and `doctor` end to end with a real command probe (a stand-in command run through
// process.execPath) that answers with the reference app's exported contract and catalog: they
// compare and report it exactly as for a TS server module.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { digestJson } from '@eachform/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { run } from './cli.ts';
import type { CliIo } from './cli.ts';
import type { Finding } from './doctor-finding.ts';
import { commandLabel } from './probe-command.ts';
import { REFERENCE_EXPORTS, referenceAnswer, writeProbeScript } from './probe-test-fixtures.ts';

let dir: string;
let script: string;
let answer: string;

const CONTRACT = 'eachform/contract.json';
const CATALOG = 'eachform/catalog.json';

function project(mode: string): string[] {
  const command = [process.execPath, script, mode, answer];
  writeFileSync(
    join(dir, 'eachform.json'),
    JSON.stringify({
      app: 'fieldservice',
      environment: 'development',
      server: { command, timeoutMs: 30_000 },
      exports: { contract: CONTRACT, catalog: CATALOG },
    }),
  );
  return command;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'df4-consumers-'));
  script = writeProbeScript(dir);
  answer = join(dir, 'answer.json');
  writeFileSync(answer, JSON.stringify(referenceAnswer()));
  mkdirSync(join(dir, 'eachform'));
  // The reference app's committed exports, byte for byte.
  copyFileSync(join(REFERENCE_EXPORTS, 'fieldservice.contract.json'), join(dir, CONTRACT));
  copyFileSync(join(REFERENCE_EXPORTS, 'fieldservice.catalog.json'), join(dir, CATALOG));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function cli(argv: readonly string[]): Promise<{ code: number; out: string; err: string }> {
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
  };
  const code = await run(argv, io);
  return { code, out: out.join('\n'), err: err.join('\n') };
}

const committedDigest = (path: string): string =>
  digestJson(JSON.parse(readFileSync(join(dir, path), 'utf8')));

describe('check with a command probe', () => {
  it('finds the reference exports in sync, as the TS module export is', async () => {
    const command = project('ok');
    const result = await cli(['check', '--json']);
    expect([result.code, result.err]).toEqual([0, '']);
    expect(JSON.parse(result.out)).toEqual({
      server: commandLabel(command),
      contract: { path: CONTRACT, state: 'same', digest: committedDigest(CONTRACT) },
      catalog: { path: CATALOG, state: 'same', digest: committedDigest(CATALOG) },
      written: [],
    });
  });

  it('finds drift (EF0501), and --write restores the reference exports', async () => {
    project('pretty');
    const reference = readFileSync(join(dir, CONTRACT), 'utf8');
    writeFileSync(join(dir, CONTRACT), JSON.stringify({ ...JSON.parse(reference), slots: {} }));
    rmSync(join(dir, CATALOG));
    const drift = await cli(['check']);
    expect(drift.code).toBe(1);
    expect(drift.out).toContain('DRIFT  contract');
    expect(drift.out).toContain('MISSING  catalog');
    expect(drift.err).toMatch(/^error\[EF0501\]/u);
    const written = await cli(['check', '--write']);
    expect(written.code).toBe(0);
    expect(committedDigest(CONTRACT)).toBe(digestJson(JSON.parse(reference)));
    expect(committedDigest(CATALOG)).toBe(
      digestJson(
        JSON.parse(readFileSync(join(REFERENCE_EXPORTS, 'fieldservice.catalog.json'), 'utf8')),
      ),
    );
    expect((await cli(['check'])).code).toBe(0);
  });

  it('fails with EF0124 and the command’s stderr when the command fails', async () => {
    project('fail');
    const result = await cli(['check']);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/^error\[EF0124\]: cannot export from .*exited with code 2/u);
    expect(result.err).toContain('DATABASE_URL is not set');
    expect(result.err).toContain('fix: Run the "server.command" of eachform.json yourself');
  });

  it('fails with EF0125 when the answer is not one JSON object', async () => {
    project('banner');
    const result = await cli(['check']);
    expect(result.err).toMatch(/^error\[EF0125\]/u);
  });
});

async function doctor(): Promise<Finding[]> {
  const result = await cli(['doctor', '--offline', '--json']);
  return Object(JSON.parse(result.out)).checks;
}

/** The statuses of the checks `id`, labelled for a readable failure. */
const status = (checks: readonly Finding[], id: string): string[] =>
  checks.filter((check) => check.id === id).map((check) => `${id}: ${check.status}`);

describe('doctor with a command probe', () => {
  it('runs the checks of the description and exports, and skips what needs a TS module', async () => {
    const command = project('ok');
    const checks = await doctor();
    for (const id of [
      'packages',
      'client bundles',
      'resolveUser',
      'runtime',
      'installation index',
    ]) {
      expect(status(checks, id)).toEqual([`${id}: skip`]);
    }
    expect(checks.filter((check) => check.id === 'server module')).toEqual([
      expect.objectContaining({ status: 'skip' }),
      expect.objectContaining({
        status: 'ok',
        detail: `\`${commandLabel(command)}\` describes fieldservice/development`,
      }),
    ]);
    expect(status(checks, 'contract')).toEqual(['contract: ok']);
    expect(status(checks, 'catalog')).toEqual(['catalog: ok']);
    expect(checks.filter((check) => check.status === 'fail')).toEqual([]);
  });

  it('fails the server module check with EF0124 when the command fails', async () => {
    project('fail');
    const checks = await doctor();
    expect(checks.find((check) => check.status === 'fail')).toMatchObject({
      id: 'server module',
      code: 'EF0124',
    });
  });
});
