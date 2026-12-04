// The side effects `eachform dev` runs through (processes, ports, HTTP, clock) and their real
// Node implementations.

import { execFile } from 'node:child_process';
import { connect, createServer } from 'node:net';

import type { CommandIo } from './commands.ts';

/** A finished child process. `error` is set when it could not run or ran too long. */
export interface ExecResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: 'not-found' | 'timeout' | 'failed';
}

/** Everything `eachform dev` touches outside itself: real in `nodeDevIo`, fakes in tests. */
export interface DevIo extends CommandIo {
  readonly cwd: string;
  readonly nodeVersion: string;
  readonly exec: (
    command: string,
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<ExecResult>;
  /** Whether something listens on 127.0.0.1:`port` (a bind test, then a bounded connect probe). */
  readonly portInUse: (port: number) => Promise<boolean>;
  /** GET `url` with a timeout; the parsed JSON of a 2xx answer, else undefined. */
  readonly getJson: (url: string, timeoutMs: number) => Promise<unknown>;
}

function realExec(
  command: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<ExecResult> {
  return new Promise((done) => {
    execFile(
      command,
      [...args],
      { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) return done({ code: 0, stdout, stderr });
        const code = typeof error.code === 'number' ? error.code : null;
        if (error.code === 'ENOENT') return done({ code, stdout, stderr, error: 'not-found' });
        if (error.killed === true) return done({ code, stdout, stderr, error: 'timeout' });
        return done(
          code === null ? { code, stdout, stderr, error: 'failed' } : { code, stdout, stderr },
        );
      },
    );
  });
}

function canBind(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () =>
      server.close(() => done(true)),
    );
  });
}

/**
 * Something answers a connect. On some hosts (WSL2) a connect to a closed loopback port gets no
 * RST and hangs in SYN-SENT, so no answer within a second counts as free.
 */
function answers(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port, timeout: 1000 });
    const finish = (open: boolean): void => {
      socket.destroy();
      done(open);
    };
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function realGetJson(url: string, timeoutMs: number): Promise<unknown> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    return body;
  } catch {
    return undefined;
  }
}

/** The real `DevIo` for the current process. */
export function nodeDevIo(io: CommandIo): DevIo {
  return {
    ...io,
    cwd: process.cwd(),
    nodeVersion: process.versions.node,
    exec: realExec,
    portInUse: async (port) => !(await canBind(port)) || (await answers(port)),
    getJson: realGetJson,
  };
}
