// The command probe's runner, with a stand-in command (a Node script run through
// process.execPath): the answer, the environment it gets, and every way it can fail.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { commandLabel, runCommandProbe } from './probe-command.ts';
import { probeFailureCode, runProbe } from './probe-run.ts';
import { referenceAnswer, writeProbeScript } from './probe-test-fixtures.ts';
import type { ProbeRequest, ProbeResult } from './probe.ts';
import type { ServerCommand } from './project.ts';

let dir: string;
let script: string;
let answer: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'df4-probe-'));
  script = writeProbeScript(dir);
  answer = join(dir, 'answer.json');
  writeFileSync(answer, JSON.stringify(referenceAnswer()));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function command(mode: string, options: Omit<ServerCommand, 'command'> = {}): ServerCommand {
  return { command: [process.execPath, script, mode, answer], ...options };
}

function request(server: ServerCommand, extra: Partial<ProbeRequest> = {}): ProbeRequest {
  return { root: dir, source: { kind: 'command', command: server }, conditions: [], ...extra };
}

function failure(result: ProbeResult): { stage: string; error: string; code: string } {
  if (result.ok) throw new Error('the probe succeeded');
  return { stage: result.stage, error: result.error, code: probeFailureCode(result) };
}

describe('runCommandProbe', () => {
  it('runs the command without a shell and reads its answer (stderr is only for logs)', async () => {
    const result = await runProbe(request(command('ok')));
    if (!result.ok) throw new Error(result.error);
    expect(result.description.appId).toBe('fieldservice');
    expect(result.contract?.digest).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect((await runProbe(request(command('pretty')))).ok).toBe(true);
  });

  it('gives it the .env files, then the shell, then server.env, then the request (and cwd)', async () => {
    writeFileSync(join(dir, '.env'), 'FROM_FILE=env\nOVERRIDDEN=env\n');
    mkdirSync(join(dir, '.eachform'));
    writeFileSync(join(dir, '.eachform', 'dev.env'), 'OVERRIDDEN=dev-env\nFROM_CONFIG=file\n');
    mkdirSync(join(dir, 'host'));
    const result = failure(
      await runCommandProbe(
        request(command('env'), { env: { EACHFORM_APP: 'console', EACHFORM_ENVIRONMENT: 'dev' } }),
        command('env', { cwd: 'host', env: { FROM_CONFIG: 'config' } }),
      ),
    );
    expect(result).toMatchObject({ stage: 'command', code: 'EF0124' });
    const seen: unknown = JSON.parse(/stderr: (.*)$/u.exec(result.error)?.[1] ?? '{}');
    expect(seen).toEqual({
      cwd: join(dir, 'host'),
      fromFile: 'env',
      overridden: 'dev-env',
      fromConfig: 'config',
      app: 'console',
      environment: 'dev',
      version: '1',
    });
  });

  it('reports a non-zero exit with the tail of stderr (EF0124)', async () => {
    const result = failure(await runProbe(request(command('fail'))));
    expect(result.code).toBe('EF0124');
    expect(result.error).toContain('exited with code 2');
    expect(result.error).toContain('stderr: connecting to the database | error: DATABASE_URL');
  });

  it('reports a command that does not exist (EF0124)', async () => {
    const result = failure(await runProbe(request({ command: ['eachform-no-such-program'] })));
    expect(result.code).toBe('EF0124');
    expect(result.error).toContain('cannot run `eachform-no-such-program`');
    expect(result.error).toContain('ENOENT');
  });

  it('kills a command past its deadline (EF0124)', async () => {
    const started = Date.now();
    const result = failure(await runProbe(request(command('hang', { timeoutMs: 300 }))));
    expect(result.code).toBe('EF0124');
    expect(result.error).toContain('did not answer within 0.3 s');
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it.each([
    ['output besides the object', 'banner', 'stdout is not one JSON object'],
    ['more than 8 MiB of output', 'huge', 'printed more than 8388608 bytes on stdout'],
  ])('refuses %s (EF0125)', async (_, mode, message) => {
    const result = failure(await runProbe(request(command(mode))));
    expect(result).toMatchObject({ stage: 'answer', code: 'EF0125' });
    expect(result.error).toContain(message);
  });

  it('refuses an answer that does not match the schema (EF0125)', async () => {
    writeFileSync(answer, JSON.stringify({ ...referenceAnswer(), probeVersion: 2 }));
    const result = failure(await runProbe(request(command('ok'))));
    expect(result).toMatchObject({ stage: 'answer', code: 'EF0125' });
    expect(result.error).toContain('probeVersion 2 is not supported');
    // Its stderr is shown with the refusal.
    expect(result.error).toContain('stderr: Compiling management v0.1.0');
  });
});

describe('commandLabel', () => {
  it('quotes what a shell would split', () => {
    expect(commandLabel(['cargo', 'run', '-q', '--bin', 'eachform-describe'])).toBe(
      'cargo run -q --bin eachform-describe',
    );
    expect(commandLabel(['sh', '-c', "echo 'hi' there"])).toBe(`sh -c 'echo '\\''hi'\\'' there'`);
  });
});
