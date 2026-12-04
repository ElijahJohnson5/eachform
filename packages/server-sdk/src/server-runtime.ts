/**
 * SDK-internal: the runtime side of `EachformServer`: connection warm-up, the installation index
 * start, the once-per-server "no runtime" warning, the health probe and the action result sweep.
 */
import { DOCUMENTS, ProtocolError, parseDocument } from '@eachform/protocol';
import type { RuntimeHealth } from '@eachform/protocol';

import { deadlineClock } from './clock.ts';
import { EachformConfigError } from './errors.ts';
import type { InstallationIndexCache } from './installation-index.ts';
import { callRuntime, warmUpConnection } from './runtime-client.ts';
import type { ResolvedRuntime } from './runtime-client.ts';
import type {
  RuntimeHealthReport,
  RuntimeState,
  SweepActionResultsReport,
} from './server-options.ts';
import type { ServerState } from './server-state.ts';

const DEFAULT_HEALTH_TIMEOUT_MS = 1000;

/** First index fetch once the warm-up connected (never blocks construction), then the timer. */
export function startInstallationIndex(state: ServerState, index: InstallationIndexCache): void {
  const warmUp = state.warmUp;
  void (async () => {
    if (warmUp) await warmUp;
    await index.refresh();
  })();
  index.startTimer();
}

/**
 * Loads the HTTP client and opens a keep-alive connection to the runtime in the background, so
 * the first guard of a fresh process does not fail closed on one-time setup (F1). Guards and
 * slot requests that arrive while it runs wait for it (bounded) before their deadline starts.
 */
export function startWarmUp(state: ServerState, runtime: ResolvedRuntime): void {
  // warmUpConnection starts its request synchronously: the HTTP client loads right here.
  const probe = warmUpConnection(runtime);
  const warmUp = (async () => {
    const result = await probe;
    const fields = { latencyMs: result.latencyMs, detail: result.detail };
    if (result.connected) state.logger.debug('eachform.runtime.connected', fields);
    else state.logger.warn('eachform.runtime.unreachable_at_startup', fields);
  })()
    .catch(() => undefined)
    .finally(() => {
      state.warmUp = undefined;
    });
  state.warmUp = warmUp;
}

/**
 * Without a runtime every guard fails closed and slots render nothing. Said once per server,
 * at the first call that needs the runtime, not at import (a `next build` imports the module
 * in many worker processes and makes no such call).
 */
export function warnIfNoRuntime(state: ServerState): void {
  if (state.runtime || state.warnedNoRuntime) return;
  state.warnedNoRuntime = true;
  state.logger.warn('eachform.runtime.not_configured', {
    detail:
      'no runtime is configured (e.g. EACHFORM_RUNTIME_URL, EACHFORM_RUNTIME_KEY_ID and EACHFORM_RUNTIME_SECRET for runtimeFromEnv()); every guard fails closed and slots render nothing',
  });
}

/** `EachformServer.sweepActionResults`. */
export async function sweepActionResults(
  state: ServerState,
  options: { readonly tenantId: string; readonly maxPages?: number },
): Promise<SweepActionResultsReport> {
  const port = state.idempotency;
  if (!port) throw new EachformConfigError('sweepActionResults needs storage');
  const maxPages = options.maxPages ?? 16;
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 10_000) {
    throw new EachformConfigError('maxPages must be an integer from 1 to 10000');
  }
  let deleted = 0;
  let scanned = 0;
  for (let page = 0; page < maxPages; page += 1) {
    // oxlint-disable-next-line no-await-in-loop -- pages follow one another
    const result = await port.sweep(options.tenantId, Date.now(), page === 0);
    deleted += result.deleted;
    scanned += result.scanned;
    if (result.wrapped) return { deleted, scanned, complete: true };
  }
  return { deleted, scanned, complete: false };
}

/** `EachformServer.runtimeHealth`. */
export async function runtimeHealth(
  server: ServerState,
  options: { readonly timeoutMs?: number },
): Promise<RuntimeHealthReport> {
  const clock = deadlineClock();
  const started = clock.now();
  const index = server.installationIndex;
  const indexStatus = () => (index ? { installationIndex: index.status() } : {});
  if (!server.runtime) {
    return {
      reachable: false,
      healthy: false,
      reason: 'not_configured',
      detail: 'no runtime',
      latencyMs: 0,
    };
  }
  const result = await callRuntime(server.runtime, {
    method: 'GET',
    path: '/v1/health',
    signed: false,
    deadline: started + (options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS),
    maxResponseBytes: DOCUMENTS['runtime-health'].maxBytes,
  });
  const latencyMs = clock.now() - started;
  if (!result.ok) {
    return {
      reachable: false,
      healthy: false,
      reason: result.kind,
      detail: result.detail,
      latencyMs,
      ...indexStatus(),
    };
  }
  let health: RuntimeHealth;
  try {
    health = parseDocument('runtime-health', result.body);
  } catch (error) {
    const detail = error instanceof ProtocolError ? error.message : 'invalid body';
    return {
      reachable: false,
      healthy: false,
      reason: 'invalid_response',
      detail,
      latencyMs,
      ...indexStatus(),
    };
  }
  const known = health.installationState === 'known';
  const state: RuntimeState =
    health.installationState === 'known' ? (health.state ?? 'active') : 'unknown';
  const generation = health.installationState === 'known' ? health.generation : null;
  const notAfter = (health.installationState === 'known' ? health.notAfter : undefined) ?? null;
  // Unauthenticated, so it may only raise the generation floor (which narrows the bypass).
  if (generation !== null) index?.observe(generation);
  if (state !== 'active') {
    server.logger.warn('eachform.runtime.state', {
      state,
      mode: health.mode,
      generation,
      notAfter,
      detail:
        state === 'expired'
          ? "the runtime's snapshot lease ended: every guarded operation is blocked until it syncs a new snapshot from the control plane"
          : 'the runtime has no valid installation snapshot: every guarded operation is blocked until it activates one',
    });
  }
  return {
    reachable: true,
    healthy: health.status === 'ok' && known && state !== 'expired',
    health,
    mode: health.mode,
    state,
    generation,
    notAfter,
    latencyMs,
    ...indexStatus(),
  };
}
