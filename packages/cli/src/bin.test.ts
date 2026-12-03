/**
 * The `adaptive` executable as a process: what `run()` tests cannot see.
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('bin.ts', import.meta.url));

it('stops quietly when the reader closes the pipe early', async () => {
  const child = spawn(process.execPath, ['--conditions=@adaptive/source', BIN, '--help'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Like `adaptive --help | head -0`: the reader is gone before the first line is written.
  child.stdout.destroy();
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const code = await new Promise<number | null>((resolve) => {
    child.on('close', resolve);
  });
  expect(stderr).not.toMatch(/EPIPE|Unhandled/);
  expect(code).toBe(0);
});
