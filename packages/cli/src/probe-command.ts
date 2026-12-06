/**
 * The command probe: for a host in any language, `server` in `eachform.json` is a command that
 * prints the server's description, contract and catalog as one JSON object on stdout
 * (`probe-answer.ts`, `eachform-probe.schema.json`). The CLI runs it:
 *
 * - from an argument list, never through a shell, in the app directory (or `server.cwd`);
 * - with the app's `.env*` files as the module probe loads them (`probe-env.ts`), then the CLI's
 *   own environment, then `server.env`, then what the command asks for (`EACHFORM_APP`,
 *   `EACHFORM_ENVIRONMENT` for `contracts sync`), and `EACHFORM_PROBE_VERSION`;
 * - under a deadline (`server.timeoutMs`, default 60 s) and a stdout cap, killing it past either;
 * - keeping the tail of stderr, shown when it fails.
 *
 * It never throws: a command that cannot start, fails or times out is stage `command` (EF0124), a
 * bad answer stage `answer` (EF0125). It does not try `resolveUser` or the runtime's health:
 * those need the host's own code paths (`eachform doctor` says so).
 */

import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

import { printable } from './errors.ts';
import { MAX_ANSWER_BYTES, PROBE_VERSION, parseProbeAnswer } from './probe-answer.ts';
import { readEnvFiles } from './probe-env.ts';
import type { ProbeRequest, ProbeResult } from './probe.ts';
import type { ServerCommand } from './project.ts';

export const DEFAULT_COMMAND_TIMEOUT_MS = 60_000;
/** How much of stderr is kept (its tail). */
const MAX_STDERR = 64 * 1024;

/** The command as one would type it, for messages (`cargo run -q --bin eachform-describe`). */
export function commandLabel(command: readonly string[]): string {
  return command
    .map((arg) => (/^[\w@%+=:,./-]+$/u.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`))
    .join(' ');
}

/** The last lines of `stderr`, on one line. */
function tail(stderr: string): string {
  return stderr.trim().split('\n').slice(-8).join(' | ');
}

/** Runs `command` for `request`. Never throws. */
export function runCommandProbe(
  request: ProbeRequest,
  command: ServerCommand,
): Promise<ProbeResult> {
  const [program = '', ...args] = command.command;
  const label = printable(commandLabel(command.command), 200);
  const timeoutMs = command.timeoutMs ?? request.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const env: Record<string, string | undefined> = {
    ...readEnvFiles(request.root),
    ...process.env,
    ...command.env,
    ...request.env,
    EACHFORM_PROBE_VERSION: String(PROBE_VERSION),
  };
  return new Promise((done) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let timer: NodeJS.Timeout | undefined;
    const child = spawn(program, args, {
      cwd: resolve(request.root, command.cwd ?? '.'),
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const finish = (result: ProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(result);
    };
    const fail = (stage: 'command' | 'answer', message: string): void => {
      const detail = tail(stderr);
      finish({
        ok: false,
        stage,
        error: printable(`${message}${detail === '' ? '' : `; stderr: ${detail}`}`, 1200),
      });
    };
    /** Stops the command and stops waiting for it (a child it started may hold the pipes). */
    const stop = (): void => {
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
    };
    timer = setTimeout(() => {
      stop();
      fail('command', `\`${label}\` did not answer within ${timeoutMs / 1000} s`);
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) {
        stop();
        fail('answer', `\`${label}\` printed more than ${MAX_ANSWER_BYTES} bytes on stdout`);
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-MAX_STDERR);
    });
    child.on('error', (error) => fail('command', `cannot run \`${label}\`: ${error.message}`));
    child.on('close', (code, signal) => {
      if (code !== 0) {
        fail(
          'command',
          `\`${label}\` ${signal === null ? `exited with code ${String(code)}` : `was killed by ${signal}`}`,
        );
        return;
      }
      const result = parseProbeAnswer(Buffer.concat(chunks));
      if (result.ok) finish(result);
      else fail('answer', `\`${label}\`: ${result.error}`);
    });
  });
}
