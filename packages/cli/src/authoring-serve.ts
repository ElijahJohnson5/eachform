/**
 * `eachform authoring serve`: runs the Studio authoring engine as a process beside a host whose
 * backend is not TypeScript (ADR-0044, console dogfood plan D3), until SIGINT or SIGTERM. The host
 * SDK's Studio relay calls it over loopback with the runtime's HMAC scheme
 * (`@eachform/authoring/serve`).
 *
 * The engine drafts against the host's contract and catalog: `--catalog` and `--contract` files,
 * else the project's server (`eachform.json`, module or command, as `check` exports it).
 * `--plan` and `--fixtures` add provider plans and preview fixtures (repeatable). Keys, address,
 * limits and the model come from the environment (`EACHFORM_AUTHORING_*`, `adapter-env.ts`).
 */

import { resolve } from 'node:path';

import { serveAuthoring } from '@eachform/authoring/serve';

import type { Invocation } from './cli-io.ts';
import { readLocal } from './commands.ts';
import { CliError, UsageError } from './errors.ts';
import { exportFromServer } from './probe-project.ts';

const MAX_INPUT_BYTES = 8 * 1024 * 1024;

function readJsonFile(invocation: Invocation, path: string, what: string): unknown {
  const bytes = readLocal(resolve(invocation.cwd, path), MAX_INPUT_BYTES, what);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new CliError(`${what} ${path} is not JSON`, { code: 'EF0182' });
  }
}

function list(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

/** The contract bundle and catalog the engine drafts against. */
async function exports(invocation: Invocation): Promise<{ catalog: unknown; contract: unknown }> {
  const { values, project } = invocation;
  const catalog = values['catalog'];
  const contract = values['contract'];
  if (typeof catalog === 'string' && typeof contract === 'string') {
    return {
      catalog: readJsonFile(invocation, catalog, 'catalog'),
      contract: readJsonFile(invocation, contract, 'contract'),
    };
  }
  if (typeof catalog === 'string' || typeof contract === 'string') {
    throw new UsageError('authoring serve: pass both --catalog and --contract, or neither');
  }
  if (project === undefined) {
    throw new CliError('authoring serve needs --catalog and --contract outside an app directory', {
      code: 'EF0182',
    });
  }
  const exported = await exportFromServer(invocation, project);
  return { catalog: exported.catalog?.document, contract: exported.contract?.document };
}

export async function authoringServe(invocation: Invocation): Promise<void> {
  const { io, values } = invocation;
  const inputs = await exports(invocation);
  let server;
  try {
    server = await serveAuthoring(
      io.env,
      {
        ...inputs,
        plans: list(values['plan']).map((path) => readJsonFile(invocation, path, 'plan')),
        fixtures: list(values['fixtures']).map((path) =>
          readJsonFile(invocation, path, 'fixtures'),
        ),
      },
      {
        flags: {
          ...(typeof values['listen'] === 'string' ? { listen: values['listen'] } : {}),
          ...(values['allow-remote'] === true ? { allowRemote: true } : {}),
        },
        log: (event, fields) => io.stderr(`${event} ${JSON.stringify(fields)}`),
      },
    );
  } catch (error) {
    // Messages name variables and files, never their values.
    throw new CliError(
      `authoring serve: ${error instanceof Error ? error.message : 'cannot start'}`,
      { code: 'EF0182' },
    );
  }
  io.stdout(`eachform authoring engine listening on ${server.url}`);
  const stopped = io.untilStopped ?? untilSignal;
  await stopped();
  await server.close();
}

/** Resolves on SIGINT or SIGTERM. */
function untilSignal(): Promise<void> {
  return new Promise((done) => {
    process.once('SIGINT', () => done());
    process.once('SIGTERM', () => done());
  });
}
