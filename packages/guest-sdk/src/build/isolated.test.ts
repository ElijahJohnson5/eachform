import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runIsolated, type IsolatedLimits } from './isolated.ts';

const LIMITS: IsolatedLimits = {
  timeoutMs: 10_000,
  cpuSeconds: 7,
  // Node itself needs more than 512 MiB of RLIMIT_DATA to start (V8 code range reservation).
  dataBytes: 1024 * 1024 * 1024,
  fileBytes: 1024 * 1024,
};

const CANARY_NAME = 'ADAPTIVE_ISOLATED_TEST_CANARY';
const CANARY = 'isolated-test-secret-canary';

let dir = '';

beforeAll(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), 'guest-isolated-test-')));
  process.env[CANARY_NAME] = CANARY;
});

afterAll(async () => {
  delete process.env[CANARY_NAME];
  await rm(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('runIsolated', () => {
  it('passes only the given environment and working directory', async () => {
    expect(process.env[CANARY_NAME]).toBe(CANARY);
    const result = await runIsolated(
      process.execPath,
      [
        '-e',
        "process.stdout.write([process.cwd(), process.env.ONLY, ...Object.keys(process.env).toSorted()].join('\\n'))",
      ],
      { cwd: dir, env: { ONLY: 'this' }, limits: LIMITS },
    );
    expect(result.code).toBe(0);
    const [cwd, only, ...names] = result.stdout.split('\n');
    expect(cwd).toBe(dir);
    expect(only).toBe('this');
    expect(result.stdout).not.toContain(CANARY);
    // Nothing else from the parent (no PATH, HOME, NODE_OPTIONS, the canary, ...).
    expect(names.filter((name) => name !== 'PWD')).toEqual(['ONLY']);
  });

  it('applies CPU, data, file-size and core-dump limits', async () => {
    const result = await runIsolated(
      '/bin/sh',
      ['-c', 'ulimit -t; ulimit -d; ulimit -f; ulimit -c'],
      { cwd: dir, env: {}, limits: LIMITS },
    );
    expect(result.code).toBe(0);
    expect(result.stdout.trim().split('\n')).toEqual([
      '7',
      String(1024 * 1024),
      // POSIX sh counts 512-byte blocks.
      String(2048),
      '0',
    ]);
  });

  it('kills a process that exceeds its CPU limit', async () => {
    const result = await runIsolated(process.execPath, ['-e', 'for (;;) {}'], {
      cwd: dir,
      env: {},
      limits: { ...LIMITS, cpuSeconds: 1 },
    });
    expect(result.timedOut).toBe(false);
    expect(['SIGXCPU', 'SIGKILL']).toContain(result.signal);
  }, 30_000);

  it('stops a process that writes past its file-size limit', async () => {
    const result = await runIsolated(
      process.execPath,
      ['-e', "require('node:fs').writeFileSync('big', Buffer.alloc(4 * 1024 * 1024))"],
      { cwd: dir, env: {}, limits: LIMITS },
    );
    expect(result.code === 0).toBe(false);
    const written = await readFile(join(dir, 'big')).catch(() => Buffer.alloc(0));
    expect(written.byteLength).toBeLessThanOrEqual(LIMITS.fileBytes);
  });

  it('kills the whole process group when the wall-clock timeout expires', async () => {
    const started = Date.now();
    const result = await runIsolated(
      '/bin/sh',
      // A background grandchild plus a foreground child, both sleeping far past the timeout.
      ['-c', 'sleep 60 & echo $! > grandchild.pid; sleep 60'],
      { cwd: dir, env: { PATH: '/bin:/usr/bin' }, limits: { ...LIMITS, timeoutMs: 500 } },
    );
    // `timedOut` names the mechanism; the time bound only catches a hang (a loaded machine is
    // slow to spawn and reap, never fast enough to make 60 s sleeps end early).
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(20_000);
    const grandchild = Number((await readFile(join(dir, 'grandchild.pid'), 'utf8')).trim());
    // The group was killed; wait for the grandchild to be gone instead of a fixed 100 ms, which a
    // loaded machine can take just to reap it. It would otherwise live for 60 s.
    const deadline = Date.now() + 20_000;
    while (alive(grandchild) && Date.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop -- polling
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
    }
    expect(alive(grandchild)).toBe(false);
  });

  it('refuses to look a tool up on PATH', async () => {
    await expect(runIsolated('node', [], { cwd: dir, env: {}, limits: LIMITS })).rejects.toThrow(
      /absolute/,
    );
  });
});
