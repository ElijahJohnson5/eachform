// `eachform authoring serve`: the engine process starts from files and the environment, answers
// on loopback until stopped, and refuses incomplete settings with EF0182 (naming, never echoing).
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { CliIo } from './cli-io.ts';
import { run } from './cli.ts';

const reference = new URL('../../../apps/reference-field-service/eachform/', import.meta.url);
const catalog = new URL('contracts/fieldservice.catalog.json', reference).pathname;
const contract = new URL('contracts/fieldservice.contract.json', reference).pathname;
const SECRET = 'ab'.repeat(32);

async function serve(
  env: Record<string, string>,
  argv: readonly string[],
  whileRunning: (url: string) => Promise<void> = async () => undefined,
) {
  const home = mkdtempSync(join(tmpdir(), 'eachform-serve-'));
  const out: string[] = [];
  const err: string[] = [];
  const { promise: stopped, resolve: release } = Promise.withResolvers<void>();
  const io: CliIo = {
    env,
    home,
    cwd: home,
    stdout: (line) => {
      out.push(line);
      const url = /listening on (\S+)/u.exec(line)?.[1];
      if (url) void whileRunning(url).finally(release);
    },
    stderr: (line) => err.push(line),
    sleep: async () => undefined,
    now: () => 0,
    readStdin: async () => '',
    untilStopped: () => stopped,
  };
  const code = await run(['authoring', 'serve', ...argv], io);
  return { code, stdout: out.join('\n'), stderr: err.join('\n'), home };
}

describe('eachform authoring serve', () => {
  it('serves the engine on loopback until stopped', async () => {
    const home = mkdtempSync(join(tmpdir(), 'eachform-script-'));
    const script = join(home, 'script.json');
    writeFileSync(script, JSON.stringify({ script: 1, steps: [] }));
    let health: unknown;
    const result = await serve(
      {
        EACHFORM_AUTHORING_KEYS: `relay-1:${SECRET}`,
        EACHFORM_AUTHORING_MODEL: 'scripted',
        EACHFORM_AUTHORING_SCRIPT: script,
      },
      ['--catalog', catalog, '--contract', contract, '--listen', '127.0.0.1:0'],
      async (url) => {
        health = await (await fetch(`${url}/v1/health`)).json();
      },
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(
      /^eachform authoring engine listening on http:\/\/127\.0\.0\.1:/u,
    );
    expect(health).toEqual({ status: 'ok' });
    expect(result.stderr).not.toContain(SECRET);
  });

  it('refuses to start without keys, a model or a loopback address', async () => {
    const files = ['--catalog', catalog, '--contract', contract];
    const noKeys = await serve({ EACHFORM_AUTHORING_MODEL: 'scripted' }, files);
    expect(noKeys.code).toBe(1);
    expect(noKeys.stderr).toContain('error[EF0182]: authoring serve: EACHFORM_AUTHORING_KEYS');
    const noModel = await serve({ EACHFORM_AUTHORING_KEYS: `relay-1:${SECRET}` }, files);
    expect(noModel.stderr).toContain('EACHFORM_AUTHORING_MODEL is not set');
    const remote = await serve({ EACHFORM_AUTHORING_KEYS: `relay-1:${SECRET}` }, [
      ...files,
      '--listen',
      '0.0.0.0:8790',
    ]);
    expect(remote.stderr).toContain('not a loopback address');
    expect(`${noKeys.stderr}${noModel.stderr}${remote.stderr}`).not.toContain(SECRET);
  });

  it('needs both export files outside an app directory', async () => {
    const one = await serve({}, ['--catalog', catalog]);
    expect(one.code).toBe(2);
    const none = await serve({}, []);
    expect(none.stderr).toContain('error[EF0182]');
  });
});
