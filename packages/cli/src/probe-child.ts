/**
 * The child side of `probe.ts`: runs in the app directory, imports the app's server module, finds
 * its `EachformServer` and prints one `@@eachform-probe@@{json}` line. It imports nothing of the
 * CLI and nothing of `@eachform/server` itself: the server is the app's own instance, used through
 * its public methods. Erasable TypeScript only (Node runs it from source with type stripping).
 *
 * Resolution follows what TypeScript bundlers accept and Node does not: `tsconfig.json` `paths`
 * (`@/*`), extensionless relative imports and `.js` specifiers of `.ts` files. `server-only`
 * resolves to an empty module (Next.js aliases it the same way for server code).
 */

import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MARKER = '@@eachform-probe@@';

interface ChildRequest {
  readonly server: string;
  readonly root: string;
  readonly exports: boolean;
  readonly users: readonly { readonly name: string; readonly headers: Record<string, string> }[];
  readonly health: boolean;
}

let answer = '';

/** The parent's request (`probe.ts` writes it; checked anyway). */
function childRequest(value: unknown): ChildRequest {
  const get = (key: string): unknown => Reflect.get(Object(value), key);
  const users = get('users');
  return {
    server: String(get('server')),
    root: String(get('root')),
    exports: get('exports') === true,
    health: get('health') === true,
    users: Array.isArray(users)
      ? users.map((user: unknown) => {
          const headers: unknown = Reflect.get(Object(user), 'headers');
          return {
            name: String(Reflect.get(Object(user), 'name')),
            headers: Object.fromEntries(
              Object.entries(Object(headers)).map(([key, item]) => [key, String(item)]),
            ),
          };
        })
      : [],
  };
}

/** Keeps the one answer; written after `main` ends (a pipe write must finish before exit). */
function emit(value: unknown): void {
  answer = `\n${MARKER}${JSON.stringify(value)}\n`;
}

function message(error: unknown): string {
  if (error instanceof Error) {
    const code = 'code' in error && typeof error.code === 'string' ? `${error.code}: ` : '';
    return `${code}${error.message}`.slice(0, 900);
  }
  return String(error).slice(0, 900);
}

/** `tsconfig.json` with comments and trailing commas removed (tsconfig is JSONC). */
function readTsconfig(root: string): { baseUrl: string; paths: Record<string, string[]> } {
  try {
    const text = readFileSync(join(root, 'tsconfig.json'), 'utf8')
      .replaceAll(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//gu, (_, string?: string) =>
        string === undefined ? '' : string,
      )
      .replaceAll(/,(\s*[}\]])/gu, '$1');
    const parsed: unknown = JSON.parse(text);
    const options: unknown =
      typeof parsed === 'object' && parsed !== null
        ? Reflect.get(parsed, 'compilerOptions')
        : undefined;
    const baseUrl: unknown =
      typeof options === 'object' && options !== null ? Reflect.get(options, 'baseUrl') : undefined;
    const paths: unknown =
      typeof options === 'object' && options !== null ? Reflect.get(options, 'paths') : undefined;
    const table: Record<string, string[]> = {};
    if (typeof paths === 'object' && paths !== null) {
      for (const [key, targets] of Object.entries(paths)) {
        if (Array.isArray(targets)) table[key] = targets.filter((t) => typeof t === 'string');
      }
    }
    return { baseUrl: resolve(root, typeof baseUrl === 'string' ? baseUrl : '.'), paths: table };
  } catch {
    return { baseUrl: root, paths: {} };
  }
}

const EXTENSIONS = ['.ts', '.mts', '.js', '.mjs', '/index.ts', '/index.js'];

/** File specifiers to try for `base` (a path without the extension the bundler would add). */
function withExtensions(base: string): string[] {
  const stems = base.endsWith('.js') ? [base.slice(0, -3)] : [];
  return [...stems.map((stem) => `${stem}.ts`), ...EXTENSIONS.map((ext) => `${base}${ext}`)];
}

function installResolver(root: string): void {
  const { baseUrl, paths } = readTsconfig(root);
  const aliases = Object.entries(paths).filter(([key]) => key.endsWith('/*') || !key.includes('*'));
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'server-only') {
        return { url: 'data:text/javascript,export{}', shortCircuit: true };
      }
      try {
        return nextResolve(specifier, context);
      } catch (error) {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'ERR_UNSUPPORTED_DIR_IMPORT') throw error;
        const candidates: string[] = [];
        if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
          const from = dirname(fileURLToPath(context.parentURL));
          candidates.push(...withExtensions(resolve(from, specifier)));
        }
        for (const [key, targets] of aliases) {
          const prefix = key.endsWith('/*') ? key.slice(0, -1) : key;
          const matches = key.endsWith('/*') ? specifier.startsWith(prefix) : specifier === key;
          if (!matches) continue;
          const rest = key.endsWith('/*') ? specifier.slice(prefix.length) : '';
          for (const target of targets) {
            const path = resolve(baseUrl, target.replace('*', rest));
            candidates.push(path, ...withExtensions(path));
          }
        }
        for (const candidate of candidates) {
          try {
            return nextResolve(pathToFileURL(candidate).href, context);
          } catch {
            // try the next one
          }
        }
        throw error;
      }
    },
  });
}

interface ServerLike {
  readonly describe: () => unknown;
  readonly exportContract: () => { readonly digest: string; readonly bundle: unknown };
  readonly exportCatalog: () => {
    readonly digest: string;
    readonly catalog: { readonly diagnostics?: readonly Record<string, unknown>[] };
  };
  readonly schemaWarnings: () => readonly unknown[];
  readonly contextFor: (request: Request) => Promise<unknown>;
  readonly runtimeHealth: (options: { timeoutMs: number }) => Promise<Record<string, unknown>>;
  readonly installationIndexStatus: () => Record<string, unknown> | undefined;
  readonly refreshInstallationIndex?: () => Promise<unknown>;
  readonly close?: () => void;
}

function isServer(value: unknown): value is ServerLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    ['describe', 'exportContract', 'exportCatalog', 'contextFor'].every(
      (name) => typeof Reflect.get(value, name) === 'function',
    )
  );
}

function looksLikeOldServer(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'exportContract') === 'function'
  );
}

async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function probeUser(
  server: ServerLike,
  origin: string,
  base: string,
  request: ChildRequest['users'][number],
): Promise<Record<string, unknown>> {
  try {
    const context = await withTimeout(
      server.contextFor(
        new Request(`${origin}${base}/slots`, { method: 'POST', headers: request.headers }),
      ),
      5000,
    );
    if (context === null || typeof context !== 'object') {
      return { name: request.name, outcome: 'none' };
    }
    const actor: unknown = Reflect.get(context, 'actor');
    return {
      name: request.name,
      outcome: 'user',
      tenantId: Reflect.get(context, 'tenantId'),
      actorId: typeof actor === 'object' && actor !== null ? Reflect.get(actor, 'id') : undefined,
      roles: typeof actor === 'object' && actor !== null ? Reflect.get(actor, 'roles') : undefined,
    };
  } catch (error) {
    return { name: request.name, outcome: 'threw', error: message(error) };
  }
}

async function main(): Promise<void> {
  const request = childRequest(JSON.parse(process.argv[2] ?? '{}'));
  installResolver(request.root);
  let module: object;
  try {
    module = Object(await import(pathToFileURL(request.server).href));
  } catch (error) {
    emit({ ok: false, stage: 'load', error: message(error) });
    return;
  }
  const entries = Object.entries(module);
  const servers = entries.flatMap(([name, value]) => (isServer(value) ? [{ name, value }] : []));
  const found = servers.find(({ name }) => name === 'eachform') ?? servers[0];
  if (found === undefined) {
    const old = entries.some(([, value]) => looksLikeOldServer(value));
    emit({
      ok: false,
      stage: 'find',
      error: old
        ? 'the module exports an Eachform server from an older @eachform/server without describe(); upgrade @eachform/server'
        : 'the module exports no Eachform server: export it, e.g. `export const eachform = createEachformServer({ ... })`',
    });
    return;
  }
  const { name: exportName, value: server } = found;
  try {
    const description = server.describe();
    const origins: unknown = Reflect.get(Object(description), 'origins');
    const basePath: unknown = Reflect.get(Object(description), 'basePath');
    const origin =
      Array.isArray(origins) && typeof origins[0] === 'string'
        ? origins[0]
        : 'http://localhost:3000';
    const base = typeof basePath === 'string' ? basePath : '/api/eachform';
    const result: Record<string, unknown> = {
      ok: true,
      exportName,
      description,
      warnings: server.schemaWarnings().map((warning) => JSON.stringify(warning).slice(0, 300)),
      users: await Promise.all(request.users.map((user) => probeUser(server, origin, base, user))),
    };
    if (request.exports) {
      const contract = server.exportContract();
      const catalog = server.exportCatalog();
      result['contract'] = { digest: contract.digest, document: contract.bundle };
      result['catalog'] = {
        digest: catalog.digest,
        document: catalog.catalog,
        diagnostics: (catalog.catalog.diagnostics ?? []).map((d) =>
          [d['severity'], d['code'], d['capability'], d['message']].map(String).join(' '),
        ),
      };
    }
    if (request.health) {
      const health = await server.runtimeHealth({ timeoutMs: 2000 });
      const reachable = health['reachable'] === true;
      result['health'] = {
        reachable,
        healthy: health['healthy'] === true,
        detail: reachable
          ? `state ${String(health['state'])}, generation ${String(health['generation'])}, mode ${String(health['mode'])}`
          : `${String(health['reason'])}: ${String(health['detail'])}`,
      };
      if (server.installationIndexStatus() !== undefined) {
        await withTimeout(server.refreshInstallationIndex?.() ?? Promise.resolve(), 5000).catch(
          () => undefined,
        );
        const index = server.installationIndexStatus() ?? {};
        result['installationIndex'] = {
          state: index['usable'] === true ? 'usable' : 'not usable',
          detail: `generation ${String(index['generation'])}, last refresh ${JSON.stringify(index['lastRefresh'] ?? null).slice(0, 200)}`,
        };
      }
    }
    emit(result);
  } catch (error) {
    emit({ ok: false, stage: 'run', error: message(error) });
  } finally {
    server.close?.();
  }
}

await main();
// The app's module may hold pools or timers: exit once the answer is written.
process.stdout.write(answer, () => process.exit(0));
