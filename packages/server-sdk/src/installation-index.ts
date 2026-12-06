/**
 * The signed installation index and the runtime-outage bypass (ADR-0008, "Runtime outage and
 * tenants without guards"; `protocol/README.md`, Installations).
 *
 * The runtime serves the control plane's signed index of which tenants have guards on which hooks
 * (`GET /v1/installation-index`, a signed request with a MACed response). With a trust root
 * configured, the SDK fetches it after warm-up, whenever it observes a newer generation from the
 * runtime and periodically, verifies it (SLH-DSA envelope under the trust root, app, environment
 * name and id, lease) and keeps the newest valid one in memory. Its generation never goes
 * backwards, and the SDK also tracks the highest generation the runtime has reported.
 *
 * During a runtime outage only, {@link InstallationIndexCache.check} lets a guarded operation
 * proceed when the cached index is valid now, its generation is at least the highest seen, and
 * the tenant has no guard on the hook. Every other case fails closed. The cache lives in memory
 * only: a host process that starts while the runtime is down has nothing to prove absence with.
 */

import { readFileSync } from 'node:fs';

import { DOCUMENTS, indexHasGuard, indexHasPanel, parseUtcSeconds } from '@eachform/protocol';
import type { InstallationIndex, TrustRoot } from '@eachform/protocol';
import { SignatureError, parseTrustRoot, verifyEnvelope } from '@eachform/protocol/signature';

import { deadlineClock } from './clock.ts';
import { EachformConfigError } from './errors.ts';
import { describeError } from './logger.ts';
import type { EachformLogger } from './logger.ts';
import { callRuntime } from './runtime-client.ts';
import type { ResolvedRuntime } from './runtime-client.ts';

/** `installationIndex` option of `createEachformServer`: enables the outage bypass. */
export interface InstallationIndexOptions {
  /**
   * The control plane's `trust-root` document (root public keys), parsed or as JSON text or
   * bytes. The index must verify under one of its roots.
   */
  readonly trustRoot: TrustRoot | string | Uint8Array;
  /**
   * Control-plane id of this environment (UUIDv7, shown in the management UI). The index must
   * name it, as well as `appId` and `environment`.
   */
  readonly environmentId: string;
  /**
   * How often to re-fetch the index, in ms, besides the fetch after warm-up and the fetch on each
   * newer generation the runtime reports. 1 000 to 86 400 000, or `0` for no periodic refresh.
   * Default 60 000.
   */
  readonly refreshIntervalMs?: number;
  /**
   * Clock for certificate and lease checks, in Unix milliseconds. Default `Date.now`. Tests
   * inject one; production code leaves it out.
   */
  readonly clock?: () => number;
}

/** The environment variables {@link installationIndexFromEnv} reads. */
export const INSTALLATION_INDEX_ENV = {
  trustRoot: 'EACHFORM_TRUST_ROOT',
  environmentId: 'EACHFORM_ENVIRONMENT_ID',
} as const;

/**
 * The installation-index settings from `EACHFORM_TRUST_ROOT` (a path to a `trust-root` JSON file,
 * or the JSON itself when it starts with `{`) and `EACHFORM_ENVIRONMENT_ID`, or `undefined` when
 * neither is set (the bypass stays off and every outage fails closed).
 *
 * @throws {EachformConfigError} when only one is set, or the trust root cannot be read or is
 *   invalid
 */
export function installationIndexFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): InstallationIndexOptions | undefined {
  const source = env[INSTALLATION_INDEX_ENV.trustRoot];
  const environmentId = env[INSTALLATION_INDEX_ENV.environmentId];
  if (!source && !environmentId) return undefined;
  if (!source || !environmentId) {
    const missing = source
      ? INSTALLATION_INDEX_ENV.environmentId
      : INSTALLATION_INDEX_ENV.trustRoot;
    throw new EachformConfigError(
      `installation index settings are incomplete: set ${missing} too, or neither`,
    );
  }
  let text: string;
  if (source.trimStart().startsWith('{')) {
    text = source;
  } else {
    try {
      text = readFileSync(source, 'utf8');
    } catch (error) {
      throw new EachformConfigError(
        `${INSTALLATION_INDEX_ENV.trustRoot}: cannot read the trust root file (${describeError(error)})`,
      );
    }
  }
  return { trustRoot: text, environmentId };
}

/** Why the bypass did not apply (logged with the `unavailable` decision). */
export type BypassRefusal =
  /** No valid index was ever fetched by this process. */
  | 'no_index'
  /** The index's lease (`notAfter`) or its signing certificate's validity has ended. */
  | 'index_expired'
  /** The runtime reported a newer generation than the cached index. */
  | 'index_older_than_seen'
  /** The index lists a guard for this tenant on this hook. */
  | 'tenant_has_guard';

export type BypassCheck =
  | { readonly allowed: true; readonly generation: number }
  | { readonly allowed: false; readonly reason: BypassRefusal };

/** How one refresh ended. */
export type IndexRefreshOutcome =
  /** A newer valid index replaced the cached one (or filled an empty cache). */
  | 'stored'
  /** The runtime served the cached generation again. */
  | 'unchanged'
  /** A valid index older than the cached one; ignored (generations never go backwards). */
  | 'stale'
  /** The runtime has no index (local mode, or no snapshot yet): `404`. */
  | 'not_found'
  /** The runtime could not be asked (unreachable, timeout, another status, MAC failure). */
  | 'failed'
  /** The index did not verify or is not for this app and environment, or has expired. */
  | 'rejected';

export interface IndexRefreshResult {
  readonly outcome: IndexRefreshOutcome;
  /** Generation of the index the runtime served, when it verified. */
  readonly generation?: number;
  /** Short diagnostic (a signature error code, an HTTP status); never key material. */
  readonly detail?: string;
}

/** Diagnostics of the cached index (`runtimeHealth().installationIndex`). */
export interface InstallationIndexStatus {
  /** Generation of the cached index, or `null` before the first valid fetch. */
  readonly generation: number | null;
  /** Its lease end (`utcSeconds`), or `null`. */
  readonly notAfter: string | null;
  /** Highest generation the runtime has reported (outcomes, slot resolutions, health, index). */
  readonly highestSeenGeneration: number | null;
  /**
   * Whether the cached index could prove absence right now: valid now and not older than the
   * highest generation seen. An outage bypass needs this plus a tenant without the hook.
   */
  readonly usable: boolean;
  /** The last refresh, or `null` before the first one ended. */
  readonly lastRefresh: (IndexRefreshResult & { readonly at: number }) | null;
}

interface CachedIndex {
  readonly index: InstallationIndex;
  readonly objectDigest: string;
  /** Unix seconds: the index is usable from (certificate `notBefore`) ... */
  readonly validFrom: number;
  /** ... until, exclusive (the earlier of the index's `notAfter` and the certificate's). */
  readonly validUntil: number;
}

/** Bounds a refresh: the index is about 22 KB and not on any request's critical path. */
const REFRESH_TIMEOUT_MS = 2000;
const DEFAULT_REFRESH_INTERVAL_MS = 60_000;
const MAX_REFRESH_INTERVAL_MS = 86_400_000;
/** At most one refresh per this many ms for generations that a refresh already tried to fetch. */
const MIN_RETRIGGER_MS = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function seconds(text: string): number {
  const value = parseUtcSeconds(text);
  // Unreachable for a verified document (the semantic stage checks the instants exist).
  if (value === undefined) throw new Error(`invalid instant ${text}`);
  return value;
}

/** Validated {@link InstallationIndexOptions}. */
export interface ResolvedIndexOptions {
  readonly trust: TrustRoot;
  readonly environmentId: string;
  readonly refreshIntervalMs: number;
  readonly clock: () => number;
}

/**
 * Validates the `installationIndex` option.
 *
 * @throws {EachformConfigError}
 */
export function resolveIndexOptions(options: InstallationIndexOptions): ResolvedIndexOptions {
  if (typeof options !== 'object' || options === null) {
    throw new EachformConfigError('installationIndex must be an object');
  }
  let trust: TrustRoot;
  try {
    const input = options.trustRoot;
    trust =
      typeof input === 'string' || input instanceof Uint8Array
        ? parseTrustRoot(input)
        : parseTrustRoot(JSON.stringify(input));
  } catch (error) {
    throw new EachformConfigError(
      `installationIndex.trustRoot is not a valid trust-root document (${describeError(error)})`,
    );
  }
  if (typeof options.environmentId !== 'string' || !UUID.test(options.environmentId)) {
    throw new EachformConfigError(
      'installationIndex.environmentId must be the environment id (a lower-case UUID)',
    );
  }
  const interval = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
  if (
    !Number.isInteger(interval) ||
    (interval !== 0 && (interval < 1000 || interval > MAX_REFRESH_INTERVAL_MS))
  ) {
    throw new EachformConfigError(
      `installationIndex.refreshIntervalMs must be 0 or an integer from 1000 to ${MAX_REFRESH_INTERVAL_MS}`,
    );
  }
  if (options.clock !== undefined && typeof options.clock !== 'function') {
    throw new EachformConfigError('installationIndex.clock must be a function');
  }
  return {
    trust,
    environmentId: options.environmentId,
    refreshIntervalMs: interval,
    clock: options.clock ?? Date.now,
  };
}

export interface IndexCacheDependencies {
  readonly appId: string;
  readonly environment: string;
  readonly runtime: ResolvedRuntime;
  readonly logger: Required<EachformLogger>;
  readonly options: ResolvedIndexOptions;
}

/** The newest valid installation index of this process, and the highest generation seen. */
export class InstallationIndexCache {
  readonly #deps: IndexCacheDependencies;
  #cached: CachedIndex | undefined;
  #highestSeen: number | undefined;
  #inflight: Promise<IndexRefreshResult> | undefined;
  #lastRefresh: (IndexRefreshResult & { readonly at: number }) | undefined;
  /** Highest generation a refresh was started for, and when (rate limit for observe()). */
  #requestedFor = -1;
  #requestedAt = Number.NEGATIVE_INFINITY;
  #timer: ReturnType<typeof setInterval> | undefined;

  constructor(deps: IndexCacheDependencies) {
    this.#deps = deps;
  }

  /** Starts the periodic refresh (an unref'd interval: never keeps the process alive). */
  startTimer(): void {
    const interval = this.#deps.options.refreshIntervalMs;
    if (interval === 0 || this.#timer !== undefined) return;
    this.#timer = setInterval(() => void this.refresh(), interval);
    this.#timer.unref?.();
  }

  stopTimer(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  #nowSeconds(): number {
    return Math.floor(this.#deps.options.clock() / 1000);
  }

  /**
   * Records a generation the runtime reported. Raising the highest seen only ever narrows the
   * bypass, so unauthenticated sources (health) may call this too. A generation newer than the
   * cached index starts a refresh in the background.
   */
  observe(generation: number): void {
    if (!Number.isSafeInteger(generation) || generation < 0) return;
    if (this.#highestSeen === undefined || generation > this.#highestSeen) {
      this.#highestSeen = generation;
    }
    if (generation === 0) return;
    const cached = this.#cached?.index.generation ?? 0;
    if (generation <= cached) return;
    const now = deadlineClock().now();
    if (generation <= this.#requestedFor && now - this.#requestedAt < MIN_RETRIGGER_MS) return;
    void this.refresh();
  }

  /** Fetches, verifies and caches the runtime's index. Single-flight; never rejects. */
  refresh(): Promise<IndexRefreshResult> {
    if (this.#inflight) return this.#inflight;
    this.#requestedFor = Math.max(this.#requestedFor, this.#highestSeen ?? 0);
    this.#requestedAt = deadlineClock().now();
    const run = this.#fetch()
      .catch((error: unknown): IndexRefreshResult => ({
        outcome: 'failed',
        detail: `internal error: ${describeError(error)}`,
      }))
      .then((result) => {
        this.#lastRefresh = { ...result, at: this.#deps.options.clock() };
        return result;
      })
      .finally(() => {
        this.#inflight = undefined;
      });
    this.#inflight = run;
    return run;
  }

  async #fetch(): Promise<IndexRefreshResult> {
    const { runtime, logger, options, appId, environment } = this.#deps;
    const result = await callRuntime(runtime, {
      method: 'GET',
      path: '/v1/installation-index',
      signed: true,
      deadline: deadlineClock().now() + REFRESH_TIMEOUT_MS,
      maxResponseBytes: DOCUMENTS['signed-envelope'].maxBytes,
    });
    if (!result.ok) {
      if (result.kind === 'http_status' && result.status === 404) {
        logger.debug('eachform.index.not_found', { detail: result.detail });
        return { outcome: 'not_found', detail: result.detail };
      }
      const detail = `${result.kind}: ${result.detail}`;
      logger.warn('eachform.index.refresh_failed', { kind: result.kind, detail: result.detail });
      return { outcome: 'failed', detail };
    }

    const now = this.#nowSeconds();
    let verified;
    try {
      verified = verifyEnvelope('eachform/installation-index', result.body, options.trust, now);
    } catch (error) {
      const code = error instanceof SignatureError ? error.code : 'invalid_envelope';
      // An authenticated runtime served an index that does not verify: misconfigured trust
      // root, a control plane signing with another root, or tampering behind the runtime.
      logger.error('eachform.index.rejected', { code, detail: describeError(error) });
      return { outcome: 'rejected', detail: code };
    }
    const index = verified.payload;
    const mismatch =
      index.app !== appId
        ? 'app'
        : index.environment.name !== environment
          ? 'environment name'
          : index.environment.id !== options.environmentId
            ? 'environment id'
            : undefined;
    if (mismatch !== undefined) {
      logger.error('eachform.index.rejected', {
        code: 'wrong_environment',
        detail: `the index is for another ${mismatch}`,
        generation: index.generation,
      });
      return { outcome: 'rejected', generation: index.generation, detail: 'wrong_environment' };
    }
    const certificate = verified.certificate;
    const validFrom = certificate ? seconds(certificate.notBefore) : Number.NEGATIVE_INFINITY;
    const validUntil = Math.min(
      seconds(index.notAfter),
      certificate ? seconds(certificate.notAfter) : Number.POSITIVE_INFINITY,
    );
    if (now >= validUntil) {
      logger.warn('eachform.index.rejected', {
        code: 'expired',
        generation: index.generation,
        notAfter: index.notAfter,
      });
      return { outcome: 'rejected', generation: index.generation, detail: 'expired' };
    }
    // Signed by the control plane and served over the MACed channel: the runtime's generation.
    this.#observeVerified(index.generation);
    const cached = this.#cached;
    if (cached && index.generation < cached.index.generation) {
      return { outcome: 'stale', generation: index.generation };
    }
    if (cached && index.generation === cached.index.generation) {
      return { outcome: 'unchanged', generation: index.generation };
    }
    this.#cached = { index, objectDigest: verified.objectDigest, validFrom, validUntil };
    logger.info('eachform.index.updated', {
      generation: index.generation,
      notAfter: index.notAfter,
      tenantsWithGuards: Object.keys(index.tenants).length,
    });
    return { outcome: 'stored', generation: index.generation };
  }

  /** Like {@link observe} without starting a refresh (the caller is the refresh). */
  #observeVerified(generation: number): void {
    if (this.#highestSeen === undefined || generation > this.#highestSeen) {
      this.#highestSeen = generation;
    }
  }

  #usable(now: number): CachedIndex | BypassRefusal {
    const cached = this.#cached;
    if (!cached) return 'no_index';
    if (now < cached.validFrom || now >= cached.validUntil) return 'index_expired';
    if (this.#highestSeen !== undefined && cached.index.generation < this.#highestSeen) {
      return 'index_older_than_seen';
    }
    return cached;
  }

  /**
   * Whether `tenant` is proven to have no guard on `hook`. Call it only for a runtime outage: it
   * says nothing about what the runtime would decide when it is up.
   */
  check(tenant: string, hook: string): BypassCheck {
    const usable = this.#usable(this.#nowSeconds());
    if (typeof usable === 'string') return { allowed: false, reason: usable };
    if (indexHasGuard(usable.index, tenant, hook)) {
      return { allowed: false, reason: 'tenant_has_guard' };
    }
    return { allowed: true, generation: usable.index.generation };
  }

  /**
   * Whether the cached index proves `tenant` has no feature UI in `slot` (ADR-0031: a region
   * render then skips the runtime). Only a usable index proves anything; it is as fresh as its
   * generation, so an install the process has not heard of yet shows on a later render.
   */
  provesNoPanel(tenant: string, slot: string): boolean {
    const usable = this.#usable(this.#nowSeconds());
    return typeof usable !== 'string' && !indexHasPanel(usable.index, tenant, slot);
  }

  status(): InstallationIndexStatus {
    const cached = this.#cached;
    return {
      generation: cached?.index.generation ?? null,
      notAfter: cached?.index.notAfter ?? null,
      highestSeenGeneration: this.#highestSeen ?? null,
      usable: typeof this.#usable(this.#nowSeconds()) !== 'string',
      lastRefresh: this.#lastRefresh ?? null,
    };
  }
}
