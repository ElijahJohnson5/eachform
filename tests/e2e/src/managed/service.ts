// One long-running process of a local stack (logs to `logs/<name>.log`), and the command and
// HTTP polling helpers the stacks share. Split out of stack.ts so that suites running more than
// one runtime (src/guard-rollout/) can start their own processes the same way.
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, type WriteStream } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

/** A command's outcome. */
export interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a command to completion, collecting its output. */
export async function capture(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd = REPO,
): Promise<RunResult> {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const code = await new Promise<number>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (status) => resolve(status ?? -1));
  });
  return { code, stdout, stderr };
}

/** Polls `url` until `ok` accepts the response (bounded; generous for a loaded machine). */
export async function waitForHttp(
  url: string,
  what: string,
  ok: (response: Response) => Promise<boolean> = async (r) => r.ok,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- polling
      const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
      // oxlint-disable-next-line no-await-in-loop -- polling
      if (await ok(response)) return;
      last = `HTTP ${response.status}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    // oxlint-disable-next-line no-await-in-loop -- polling
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${what} did not become ready at ${url}: ${last}`);
}

/** One long-running process of the stack, logging to `logs/<name>.log`. */
export class Service {
  private child: ChildProcess | undefined;
  private log: WriteStream | undefined;
  private exited: Promise<unknown> | undefined;

  readonly name: string;
  private readonly logDir: string;
  private readonly echo: boolean;

  // Plain fields, no parameter properties: `stack:managed` runs this file with Node's type
  // stripping, which does not support them.
  constructor(name: string, logDir: string, echo: boolean) {
    this.name = name;
    this.logDir = logDir;
    this.echo = echo;
  }

  get running(): boolean {
    return this.child !== undefined;
  }

  start(command: string, args: readonly string[], env: NodeJS.ProcessEnv, cwd = REPO): void {
    if (this.child !== undefined) throw new Error(`${this.name} is already running`);
    this.log ??= createWriteStream(`${this.logDir}/${this.name}.log`, { flags: 'a' });
    const log = this.log;
    log.write(`\n--- ${new Date().toISOString()} start ${command} ${args.join(' ')}\n`);
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const write = (chunk: Buffer) => {
      log.write(chunk);
      if (this.echo) process.stderr.write(`[${this.name}] ${chunk.toString()}`);
    };
    child.stdout?.on('data', write);
    child.stderr?.on('data', write);
    this.exited = new Promise<void>((resolve) => {
      child.on('exit', (code, signal) => {
        log.write(`--- ${new Date().toISOString()} exit ${String(code ?? signal)}\n`);
        if (this.child === child) this.child = undefined;
        resolve();
      });
    });
    this.child = child;
  }

  /** SIGTERM, then SIGKILL after `graceMs`; resolves once the process is gone. */
  async stop(graceMs = 15_000): Promise<void> {
    const child = this.child;
    if (child === undefined) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), graceMs);
    await this.exited;
    clearTimeout(timer);
    this.child = undefined;
  }

  /** Synchronous kill for process exit handlers. */
  killNow(): void {
    this.child?.kill('SIGKILL');
  }
}
