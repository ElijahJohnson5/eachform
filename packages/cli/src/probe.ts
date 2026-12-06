/**
 * What a probe of the app's server reports, and the module probe: it loads the app's server
 * module the way its server would, in a child Node process, and reports what it registered: the
 * wiring (`eachform.describe()`), the exported contract and catalog, the schema warnings, what
 * `resolveUser` answers for test requests, and the runtime's health. `doctor`, `check`,
 * `contracts sync` and `dev` use it through `runProbe` (`probe-run.ts`), which runs the command
 * probe (`probe-command.ts`) instead when `server` in `eachform.json` is a command.
 *
 * The child runs with `--conditions=react-server` (so `server-only` and React server builds
 * resolve) plus the project's `conditions`, the app's `.env*` files and `.eachform/dev.env`, in
 * the app directory. It resolves TypeScript the way bundlers do (`tsconfig.json` paths such as
 * `@/*`, extensionless relative imports; see `probe-child.ts`). The module is the app's own code:
 * this runs it, as `next dev` would, and nothing the browser sends reaches it.
 */

import { spawn } from 'node:child_process';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { printable } from './errors.ts';
import { envFilesIn } from './probe-env.ts';
import type { ServerCommand } from './project.ts';

/** The marker before the child's one JSON line on stdout. */
export const PROBE_MARKER = '@@eachform-probe@@';
const MAX_OUTPUT = 16 * 1024 * 1024;

/** A request `resolveUser` is asked about. */
export interface ProbeUserRequest {
  readonly name: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** What describes the server: its TS module, or a command (a host in any language). */
export type ProbeSource =
  | { readonly kind: 'module'; /** Absolute. */ readonly path: string }
  | { readonly kind: 'command'; readonly command: ServerCommand };

export interface ProbeRequest {
  /** The app directory: the child's working directory (a command's `cwd` is relative to it). */
  readonly root: string;
  readonly source: ProbeSource;
  /** Node import conditions besides `react-server` (module probe only). */
  readonly conditions: readonly string[];
  /** Variables added to the child's environment (e.g. `EACHFORM_ENVIRONMENT`). */
  readonly env?: Readonly<Record<string, string>>;
  /** Include the contract and catalog documents (a command probe always includes them). */
  readonly exports?: boolean;
  /** Ask `resolveUser` about these requests (module probe only). */
  readonly users?: readonly ProbeUserRequest[];
  /** Probe the runtime's health and the installation index (module probe only). */
  readonly health?: boolean;
  readonly timeoutMs?: number;
}

/** What `resolveUser` answered for one test request. */
export interface ProbeUser {
  readonly name: string;
  readonly outcome: 'none' | 'user' | 'threw';
  readonly tenantId?: string;
  readonly actorId?: string;
  readonly roles?: readonly string[];
  readonly error?: string;
}

/** `eachform.describe()` as the child reports it (see `@eachform/server`). */
export interface ProbeDescription {
  readonly appId: string;
  readonly environment: string;
  readonly basePath: string;
  readonly resolver: 'resolveUser' | 'resolveContext' | 'none';
  readonly origins: readonly string[];
  readonly runtime: boolean;
  readonly storage: boolean;
  readonly audit: boolean;
  readonly installationIndex: boolean;
  readonly guardFleet: readonly string[];
  readonly studio: {
    readonly enabled: boolean;
    readonly custom: boolean;
    readonly environment: boolean;
  };
  readonly registrations: Readonly<Record<string, readonly string[]>>;
}

export interface ProbeExport {
  readonly digest: string;
  readonly document: unknown;
}

export type ProbeResult =
  | {
      readonly ok: true;
      /** The export the module's server was found under (`eachform`); `command` for a command. */
      readonly exportName: string;
      readonly description: ProbeDescription;
      readonly warnings: readonly string[];
      readonly contract?: ProbeExport;
      readonly catalog?: ProbeExport & { readonly diagnostics: readonly string[] };
      readonly users: readonly ProbeUser[];
      readonly health?: {
        readonly reachable: boolean;
        readonly healthy: boolean;
        readonly detail: string;
      };
      readonly installationIndex?: { readonly state: string; readonly detail: string };
    }
  | {
      readonly ok: false;
      /**
       * `load`: the module or its imports failed; `find`: no server export; `run`: a call failed;
       * `command`: the command did not start, failed or timed out; `answer`: its output is not a
       * valid probe answer (`eachform-probe.schema.json`).
       */
      readonly stage: ProbeStage;
      readonly error: string;
    };

export type ProbeStage = 'load' | 'find' | 'run' | 'command' | 'answer';

/** The child script next to this module (`.ts` from source, `.js` when built). */
function childScript(): string {
  const self = fileURLToPath(import.meta.url);
  return join(self, '..', `probe-child${extname(self)}`);
}

/** Runs the module probe in a child Node process. Never throws. */
export async function runModuleProbe(request: ProbeRequest, server: string): Promise<ProbeResult> {
  const conditions = ['react-server', ...request.conditions.filter((c) => c !== 'react-server')];
  const envFiles = envFilesIn(request.root);
  const args = [
    ...conditions.map((condition) => `--conditions=${condition}`),
    ...envFiles.map((file) => `--env-file=${file}`),
    '--no-warnings',
    childScript(),
    JSON.stringify({
      server,
      root: request.root,
      exports: request.exports === true,
      users: request.users ?? [],
      health: request.health === true,
    }),
  ];
  return new Promise((done) => {
    const child = spawn(process.execPath, args, {
      cwd: request.root,
      env: { ...process.env, ...request.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: request.timeoutMs ?? 60_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_OUTPUT) stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_OUTPUT) stderr += chunk;
    });
    child.on('error', (error) =>
      done({ ok: false, stage: 'load', error: `cannot start node: ${error.message}` }),
    );
    child.on('close', (code, signal) => {
      const line = stdout.split('\n').find((candidate) => candidate.startsWith(PROBE_MARKER));
      if (line !== undefined) {
        try {
          // The child is the app's own code; its answer is still checked where it is used.
          const parsed: unknown = JSON.parse(line.slice(PROBE_MARKER.length));
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- written by probe-child
          done(parsed as ProbeResult);
          return;
        } catch {
          // fall through: report the output
        }
      }
      const tail = stderr.trim().split('\n').slice(-6).join(' | ');
      done({
        ok: false,
        stage: 'load',
        error: printable(
          signal === 'SIGTERM'
            ? `the server module did not load within ${(request.timeoutMs ?? 60_000) / 1000} s`
            : tail || `node exited with code ${String(code)}`,
          900,
        ),
      });
    });
  });
}
