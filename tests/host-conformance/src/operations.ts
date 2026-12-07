/**
 * Runs one operation case (`runtime-calls.json`, `fail-closed.json`, `installation-index.json`,
 * `handlers.json`) against `@eachform/server`: a server built from the case's registrations,
 * talking to the scripted runtime, then one call (a browser request to `eachform.handler`, a
 * guard evaluation, the health probe or an installation index refresh). Returns what was
 * observed, unmasked: the runtime requests as received and the call's result.
 */

import { ActionError } from '@eachform/server';
import type { EachformServer } from '@eachform/server';
import type { MemoryStore } from '@eachform/server/storage/memory';
import { useManualDeadlines } from '@eachform/server/testing';

import { FIXTURES_URL, readFixtureBytes, readJson, registrations } from './fixtures.ts';
import type { OperationCase, OperationSuite, StoreState } from './fixtures.ts';
import { driverState, serverFor } from './registrations.ts';
import { startScriptedRuntime } from './scripted-runtime.ts';
import type { ReceivedRequest } from './scripted-runtime.ts';
import { seededStore, storeState } from './store.ts';

/** The origin the handler cases' browser requests are sent to. */
export const APP_ORIGIN = 'https://app.example.test';

/** How far the runner moves the SDK's deadline clock when a scripted answer never comes. */
const NEVER_ADVANCE_MS = 60_000;

export interface Observed {
  readonly requests: readonly ReceivedRequest[];
  /** Requests the script had no answer for. */
  readonly unexpected: number;
  readonly response?: {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly json: unknown;
  };
  readonly decision?: unknown;
  readonly health?: unknown;
  readonly refresh?: unknown;
  /** What a server-side call returned (`resolvePage`, `listNavigation`, ...). */
  readonly result?: unknown;
  /** The storage adapter's entries after the call (cases with a `store`). */
  readonly store?: StoreState;
  /** The submit audit events the host's sink received (cases with a `store`). */
  readonly audit?: readonly unknown[];
  /** The action audit events `onAudit` received (cases with a `store`). */
  readonly actionAudit?: readonly unknown[];
  /** What the SDK logged (event names and fields), to explain a failing case. Not compared. */
  readonly logs?: readonly string[];
}

/** A logger that keeps each event as one line. */
function recorder(lines: string[]) {
  const record =
    (level: string) =>
    (event: string, fields?: Readonly<Record<string, unknown>>): void => {
      lines.push(`${level} ${event} ${JSON.stringify(fields ?? {})}`);
    };
  return {
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  };
}

/** A JSON copy (drops `undefined` members, as the case files cannot hold them). */
function plain(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

/** Waits in real time until `ready()`; fails after 10 s. */
async function until(ready: () => boolean, what: string): Promise<void> {
  const started = performance.now();
  while (!ready()) {
    if (performance.now() - started > 10_000) throw new Error(`timed out waiting for ${what}`);
    // oxlint-disable-next-line no-await-in-loop -- polling in real time
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/** The trust root a case names: `<file below protocol/fixtures/>#<key of its trustRoots>`. */
function trustRoot(reference: string): unknown {
  const [file = '', key = ''] = reference.split('#');
  const document = readJson<{ trustRoots: Record<string, unknown> }>(file, FIXTURES_URL);
  return document.trustRoots[key];
}

/** The context a server-side call needs: the case's, never `null`. */
function contextOf(test: OperationCase) {
  if (test.context === null) throw new TypeError(`${test.name}: this call needs a context`);
  return test.context;
}

async function call(
  server: EachformServer,
  test: OperationCase,
  abort: AbortController,
): Promise<Observed> {
  const operation = test.call;
  if ('handler' in operation) {
    const { method, path, headers, json, text } = operation.handler;
    const body = text ?? (json === undefined ? undefined : JSON.stringify(json));
    const response = await server.handler(
      new Request(`${APP_ORIGIN}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
      }),
    );
    const raw = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw;
    }
    return {
      requests: [],
      unexpected: 0,
      response: {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        json: parsed,
      },
    };
  }
  if ('guard' in operation) {
    const { hook, input, traceId, member, cancel } = operation.guard;
    const context = contextOf(test);
    if (cancel === 'before') abort.abort();
    const decision = await server.evaluateGuard(hook, input, {
      context,
      ...(traceId === undefined ? {} : { traceId }),
      ...(member === undefined ? {} : { member }),
      ...(cancel === undefined ? {} : { signal: abort.signal }),
    });
    return { requests: [], unexpected: 0, decision: plain(decision) };
  }
  if ('invokeAction' in operation) {
    const { action, input, idempotencyKey, traceId } = operation.invokeAction;
    const handle = driverState(server).actions.get(action);
    if (!handle) throw new TypeError(`${test.name}: action ${action} is not registered`);
    try {
      const output = await handle.invoke(input, {
        context: contextOf(test),
        host: undefined,
        idempotencyKey,
        ...(traceId === undefined ? {} : { traceId }),
      });
      return { requests: [], unexpected: 0, result: { output: plain(output) ?? null } };
    } catch (error) {
      if (!(error instanceof ActionError)) throw error;
      return { requests: [], unexpected: 0, result: { error: plain(error.toProblemDetails()) } };
    }
  }
  if ('sweepActionResults' in operation) {
    const result = await server.sweepActionResults(operation.sweepActionResults);
    return { requests: [], unexpected: 0, result: plain(result) };
  }
  if ('attestGuardReadiness' in operation) {
    const { member, ...request } = operation.attestGuardReadiness;
    const result = await server.attestGuardReadiness(member, request);
    return { requests: [], unexpected: 0, result: plain(result) };
  }
  if ('openGuardAttestation' in operation) {
    const { member, token } = operation.openGuardAttestation;
    const claims = server.openGuardAttestation(member, token);
    return { requests: [], unexpected: 0, result: { claims: plain(claims) ?? null } };
  }
  if ('health' in operation) {
    return { requests: [], unexpected: 0, health: plain(await server.runtimeHealth()) };
  }
  if ('resolvePage' in operation) {
    const result = await server.resolvePage(test.context, operation.resolvePage);
    return { requests: [], unexpected: 0, result: plain(result) };
  }
  if ('listNavigation' in operation) {
    const result = await server.listNavigation(test.context, operation.listNavigation);
    return { requests: [], unexpected: 0, result: plain(result) };
  }
  if ('resolveRegion' in operation) {
    const result = await server.resolveRegion(test.context, operation.resolveRegion);
    return { requests: [], unexpected: 0, result: plain(result) };
  }
  if ('resolveNavigation' in operation) {
    const result = await server.resolveNavigation(test.context, operation.resolveNavigation);
    return { requests: [], unexpected: 0, result: plain(result) };
  }
  return {
    requests: [],
    unexpected: 0,
    refresh: plain(await server.refreshInstallationIndex()),
  };
}

/** Runs `test` of `suite` and returns what happened. */
export async function runOperation(suite: OperationSuite, test: OperationCase): Promise<Observed> {
  const clock = useManualDeadlines();
  const secret = Uint8Array.from(Buffer.from(suite.server.runtime.secret, 'hex'));
  const runtime = await startScriptedRuntime({
    keyId: suite.server.runtime.keyId,
    secret,
    script: test.runtime,
    readFixture: readFixtureBytes,
  });
  const index = test.installationIndex;
  const logs: string[] = [];
  const store: MemoryStore | undefined =
    test.store === undefined ? undefined : await seededStore(test.store);
  const audit: unknown[] = [];
  const actionAudit: unknown[] = [];
  let server: EachformServer | undefined;
  try {
    server = serverFor(registrations(test.registrations), {
      runtime: {
        url: runtime.url,
        keyId: suite.server.runtime.keyId,
        secret: suite.server.runtime.secret,
        // The construction-time health probe is part of a case only when it says so.
        warmUp: test.warmUp ?? false,
      },
      ...(test.guardFleet === undefined
        ? {}
        : {
            guardFleet: Object.fromEntries(
              test.guardFleet.map((member) => [
                member,
                {
                  url: runtime.url,
                  keyId: suite.server.runtime.keyId,
                  secret: suite.server.runtime.secret,
                  warmUp: false,
                },
              ]),
            ),
          }),
      resolveContext: () => test.context,
      slotRoute: { allowedOrigins: suite.server.allowedOrigins },
      logger: recorder(logs),
      ...(store === undefined
        ? {}
        : {
            storage: store,
            onSubmitAudit: (event: unknown) => {
              audit.push(plain(event));
            },
            onAudit: (event: unknown) => {
              actionAudit.push(plain(event));
            },
          }),
      ...(index === undefined
        ? {}
        : {
            installationIndex: {
              trustRoot: JSON.stringify(trustRoot(index.trustRoot)),
              environmentId: index.environmentId,
              clock: () => Date.parse(index.now),
              refreshIntervalMs: 0,
            },
          }),
    });
    // With an index, the SDK fetches it at start; wait for that fetch (refresh joins it).
    if (index !== undefined && !('refreshInstallationIndex' in test.call)) {
      await server.refreshInstallationIndex();
    }
    const never = test.runtime.findIndex((answer) => answer.behavior === 'never');
    const abort = new AbortController();
    const cancelDuring = 'guard' in test.call && test.call.guard.cancel === 'during';
    const driver = driverState(server);
    let settled = false;
    const pending = call(server, test, abort).finally(() => {
      settled = true;
    });
    if (never >= 0) {
      // An answer that never comes: cancel the call, or let its deadline elapse.
      await until(() => runtime.requests.length > never, `request ${never + 1}`);
      if (cancelDuring) abort.abort();
      else clock.advance(NEVER_ADVANCE_MS);
    } else {
      // A host callback that never answers: let its deadline elapse once it started.
      await until(() => settled || driver.stalled > 0, 'the call or a stalled callback');
      if (!settled) clock.advance(NEVER_ADVANCE_MS);
    }
    const observed = await pending;
    const requests = [...runtime.requests];
    // Requests sent at once arrive in any order: compared by path (a stable sort).
    if (test.requestOrder === 'path') {
      requests.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }
    return {
      ...observed,
      requests,
      unexpected: runtime.unexpected,
      logs,
      ...(store === undefined ? {} : { store: await storeState(store), audit, actionAudit }),
    };
  } finally {
    server?.close();
    await runtime.close();
  }
}
