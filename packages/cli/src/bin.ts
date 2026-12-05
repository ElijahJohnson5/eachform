#!/usr/bin/env node
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import { run } from './cli.ts';

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buffer.length;
    if (total > 4096) throw new Error('standard input is too long for a token');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

/** Asks on the terminal; undefined when standard input is not one (then `--yes` is needed). */
const confirm = process.stdin.isTTY
  ? async (question: string): Promise<boolean> => {
      const terminal = createInterface({ input: process.stdin, output: process.stderr });
      try {
        const answer = await terminal.question(`${question} [y/N] `);
        return /^y(es)?$/iu.test(answer.trim());
      } finally {
        terminal.close();
      }
    }
  : undefined;

/**
 * Asks for a line on the terminal; with `secret`, nothing typed is echoed (for tokens). Undefined
 * when standard input is not a terminal (then commands need the value as a flag).
 */
const prompt = process.stdin.isTTY
  ? async (question: string, options: { readonly secret?: boolean } = {}): Promise<string> => {
      let muted = false;
      const output = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          if (!muted) process.stderr.write(chunk);
          callback();
        },
      });
      const terminal = createInterface({ input: process.stdin, output, terminal: true });
      try {
        const answer = terminal.question(question);
        muted = options.secret === true;
        return await answer;
      } finally {
        terminal.close();
        if (muted) process.stderr.write('\n');
      }
    }
  : undefined;

// A reader that closes the pipe early (`eachform build status <id> | head -1`) is not an error:
// stop quietly, as a SIGPIPE would, instead of crashing with an unhandled EPIPE.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE') throw error;
    process.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
  });
}

process.exitCode = await run(process.argv.slice(2), {
  env: process.env,
  home: homedir(),
  stdout: (line) => process.stdout.write(`${line}\n`),
  stderr: (line) => process.stderr.write(`${line}\n`),
  sleep: (ms) => sleep(ms),
  now: () => Date.now(),
  readStdin,
  cwd: process.cwd(),
  ...(confirm === undefined ? {} : { confirm }),
  ...(prompt === undefined ? {} : { prompt }),
});
