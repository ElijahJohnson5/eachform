/**
 * Runs a guard build subprocess (bundler, compiler) with nothing inherited from the caller:
 *
 * - an **explicit environment** (no `process.env`: no `.env` secrets, no `NODE_OPTIONS`,
 *   no `ESBUILD_BINARY_PATH`, no `PATH` unless the caller passes a fixed one);
 * - a caller-provided **working directory** (a fresh temp dir);
 * - POSIX **resource limits** (CPU seconds, data/heap size, written file size, no core dumps),
 *   applied by `/bin/sh` `ulimit` before `exec`, so they hold for every descendant;
 * - a **wall-clock timeout** that kills the whole process group.
 *
 * This is a local stand-in for the isolated, disposable build worker the spec requires (spec §3,
 * §11: separate credentials, network and quotas). It does not isolate the network or the
 * filesystem; see docs/phase0/sandbox.md §1.
 */
import { spawn } from 'node:child_process';

import { GuardBuildError } from './errors.ts';

/** Resource limits for one subprocess tree. */
export interface IsolatedLimits {
  /** Wall-clock limit in milliseconds. The process group is killed when it expires. */
  readonly timeoutMs: number;
  /** `RLIMIT_CPU`: CPU seconds per process (the kernel kills the process when exceeded). */
  readonly cpuSeconds: number;
  /** `RLIMIT_DATA` in bytes: heap and private writable mappings (Linux). */
  readonly dataBytes: number;
  /** `RLIMIT_FSIZE` in bytes: largest file the process may write. */
  readonly fileBytes: number;
}

export interface IsolatedRunOptions {
  /** Working directory. Callers pass a fresh temp dir. */
  readonly cwd: string;
  /** The complete environment of the child. Nothing else is inherited. */
  readonly env: Readonly<Record<string, string>>;
  readonly limits: IsolatedLimits;
  /** Written to the child's stdin, which is then closed. */
  readonly stdin?: string;
  /** Captured stdout/stderr are truncated to this many bytes each (default 1 MiB). */
  readonly maxOutputBytes?: number;
}

export interface IsolatedRunResult {
  /** Exit code, or `null` when the process was killed by a signal. */
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  /** The wall-clock timeout fired and the process group was killed. */
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/** Fixed shell: never looked up on `PATH`. */
const SHELL = '/bin/sh';

/**
 * Applies the limits, then replaces the shell with the target (`$0`, `"$@"`). Soft and hard limits
 * are both set, so the child cannot raise them. `ulimit -f` counts 512-byte blocks in POSIX `sh`;
 * `-d` counts KiB.
 */
function limitScript(limits: IsolatedLimits): string {
  const cpu = Math.max(1, Math.ceil(limits.cpuSeconds));
  const dataKiB = Math.max(1, Math.floor(limits.dataBytes / 1024));
  const fileBlocks = Math.max(1, Math.floor(limits.fileBytes / 512));
  return [
    'ulimit -c 0',
    `ulimit -t ${cpu}`,
    `ulimit -d ${dataKiB}`,
    `ulimit -f ${fileBlocks}`,
    'exec "$0" "$@"',
  ].join(' && ');
}

/** Captures up to `limit` bytes of a stream. */
function capture(limit: number): { push(chunk: Buffer): void; text(): string } {
  const chunks: Buffer[] = [];
  let size = 0;
  return {
    push(chunk) {
      if (size < limit) {
        const part = chunk.subarray(0, limit - size);
        chunks.push(part);
        size += part.byteLength;
      }
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
  };
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** Runs `file` (an absolute path) with `args` under the given environment and limits. */
export async function runIsolated(
  file: string,
  args: readonly string[],
  options: IsolatedRunOptions,
): Promise<IsolatedRunResult> {
  if (process.platform === 'win32') {
    throw new GuardBuildError('guard builds need a POSIX host (/bin/sh and ulimit)');
  }
  if (!file.startsWith('/')) {
    throw new GuardBuildError(`build tools must be absolute paths, got "${file}"`);
  }
  const limit = options.maxOutputBytes ?? 1024 * 1024;
  const stdout = capture(limit);
  const stderr = capture(limit);
  const child = spawn(SHELL, ['-c', limitScript(options.limits), file, ...args], {
    cwd: options.cwd,
    // Spread into a fresh object: Node must not see (or fall back to) process.env.
    env: { ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    // Own process group, so a timeout kills the compiler and everything it spawned.
    detached: true,
    windowsHide: true,
  });
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  // The child may exit (or be killed) before reading stdin; that must not crash the build.
  child.stdin.on('error', () => undefined);
  child.stdin.end(options.stdin ?? '');

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killGroup(child.pid);
  }, options.limits.timeoutMs);

  try {
    const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>(
      (resolvePromise, reject) => {
        child.once('error', reject);
        child.once('close', (exitCode, exitSignal) => resolvePromise([exitCode, exitSignal]));
      },
    );
    return { code, signal, timedOut, stdout: stdout.text(), stderr: stderr.text() };
  } finally {
    clearTimeout(timer);
    // Nothing the tool started may outlive it.
    killGroup(child.pid);
  }
}

function mib(bytes: number): string {
  return `${Math.round(bytes / 1024 / 1024)} MiB`;
}

function summary(limits: IsolatedLimits): string {
  return `limits: ${limits.timeoutMs} ms wall clock, ${limits.cpuSeconds} s CPU per process, ${mib(limits.dataBytes)} data, ${mib(limits.fileBytes)} per file`;
}

/**
 * One-line description of how a subprocess ended, for build errors. A descendant killed by a
 * limit usually surfaces as a plain non-zero exit of the tool, so the limits are always listed.
 */
export function describeExit(result: IsolatedRunResult, limits: IsolatedLimits): string {
  return `${exitReason(result, limits)} (${summary(limits)})`;
}

function exitReason(result: IsolatedRunResult, limits: IsolatedLimits): string {
  if (result.timedOut) {
    return `exceeded the ${limits.timeoutMs} ms wall-clock limit and was killed`;
  }
  if (result.signal === 'SIGXCPU' || result.signal === 'SIGKILL') {
    return `was killed by ${result.signal} (CPU limit ${limits.cpuSeconds} s or memory limit ${limits.dataBytes} bytes)`;
  }
  if (result.signal === 'SIGXFSZ') {
    return `exceeded the ${limits.fileBytes}-byte output file limit`;
  }
  if (result.signal !== null) {
    return `was killed by ${result.signal}`;
  }
  return `exited with code ${String(result.code)}`;
}
