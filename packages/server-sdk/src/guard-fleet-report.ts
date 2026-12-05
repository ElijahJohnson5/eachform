/**
 * Reporting a host's guard rollouts to the control plane (ADR-0021, amended by E7-d): after the
 * host commits a rollout step (staged, activated, refused, suspended), it tells management, which
 * shows the state in the Console and decides from it what Studio calls active (ADR-0026).
 *
 * The report travels with the environment's Studio broker token (`EACHFORM_STUDIO_BROKER_TOKEN`),
 * issued with the `guard-rollouts:report` scope; management accepts it only for the broker's own
 * app and environment. Reporting is advisory and best-effort: it never decides enforcement (the
 * host's committed rollout row and fence do), so {@link GuardRolloutReporter} never throws. It
 * retries a failed transport or a 5xx with the same `reportId`, which management records at most
 * once per environment (a retry or a replayed request changes nothing).
 */

import { randomBytes } from 'node:crypto';
import { Agent } from 'node:https';

import { EachformConfigError } from './errors.ts';
import { httpsRequest } from './https-request.ts';
import { STUDIO_ENV } from './server-handler.ts';
import { secureTlsOptions } from './tls.ts';
import type { SecureTlsInput } from './tls.ts';

/** The app and environment the reporter names, besides {@link STUDIO_ENV}'s URL and token. */
export const GUARD_REPORT_ENV = {
  app: 'EACHFORM_APP',
  environment: 'EACHFORM_ENVIRONMENT',
} as const;

/** A rollout state as the host committed it. */
export type GuardRolloutState = 'staging' | 'open' | 'blocked' | 'suspended';

/** One committed rollout step of a tenant's hook. */
export interface GuardRolloutReport {
  /** The tenant's external id (mapped in the environment). */
  readonly tenant: string;
  /** The guarded hook, e.g. `job.complete.before`. */
  readonly hook: string;
  readonly state: GuardRolloutState;
  /** The enforced generation (for `staging`, the candidate's). */
  readonly generation: number;
  /** The guard set the state is about: at most 16 `{ feature, artifact }`. */
  readonly guards?: readonly { readonly feature: string; readonly artifact: string }[];
  /** Why activation was refused or the hook suspended (plain text, at most 1000 characters). */
  readonly message?: string;
  /**
   * This report's id: 16-128 of `[A-Za-z0-9._:-]`, unique per environment. Pass one derived from
   * the committed step (the rollout row's id and version) so that a report repeated after a
   * restart is recorded once; by default a random one is made per call.
   */
  readonly reportId?: string;
}

/** What became of a report. */
export type GuardReportResult =
  | {
      readonly ok: true;
      /** False when management had this `reportId` already (a retry or a replay). */
      readonly recorded: boolean;
      readonly reportId: string;
    }
  | {
      readonly ok: false;
      /** Short diagnostic for operators: HTTP status and management's refusal code. */
      readonly detail: string;
      readonly reportId: string;
    };

/** Sends one rollout report. Never throws. */
export type GuardRolloutReporter = (report: GuardRolloutReport) => Promise<GuardReportResult>;

export interface GuardRolloutReporterOptions {
  /** Management's base URL (https, or http on loopback) and the environment's Studio broker. */
  readonly controlPlane: {
    readonly url: string;
    readonly brokerToken: string;
    readonly tls?: SecureTlsInput;
  };
  readonly app: string;
  readonly environment: string;
  /** Tries per report (default 3), with `retryDelayMs` (default 500) doubling in between. */
  readonly attempts?: number;
  readonly retryDelayMs?: number;
  /** Per-try deadline (default 10 s). */
  readonly timeoutMs?: number;
  /** Waits between tries (tests pass a fake). */
  readonly sleep?: (ms: number) => Promise<void>;
}

const BEARER = /^[A-Za-z0-9._~-]{1,512}$/u;
const SLUG = /^[a-z][a-z0-9-]{0,62}$/u;
const REPORT_ID = /^[A-Za-z0-9._:-]{16,128}$/u;
const CODE = /^[a-z][a-z0-9_]{0,63}$/u;

function isLoopback(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === '[::1]' || hostname === 'localhost';
}

/**
 * A reporter for one app and environment.
 *
 * @throws {EachformConfigError} for an invalid URL (not https, or http off loopback), token, app
 *   or environment
 */
export function guardRolloutReporter(options: GuardRolloutReporterOptions): GuardRolloutReporter {
  let base: URL;
  try {
    base = new URL(options.controlPlane.url);
  } catch {
    throw new EachformConfigError('the guard report URL is not a valid URL');
  }
  const secure = base.protocol === 'https:';
  if (
    (!secure && (base.protocol !== 'http:' || !isLoopback(base.hostname))) ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new EachformConfigError('the guard report URL must be https (or http on loopback)');
  }
  if (!BEARER.test(options.controlPlane.brokerToken)) {
    throw new EachformConfigError('the Studio broker token is not a valid bearer token');
  }
  if (!SLUG.test(options.app) || !SLUG.test(options.environment)) {
    throw new EachformConfigError('the guard report app and environment must be slugs');
  }
  const url = `${base.origin}${base.pathname.replace(/\/+$/u, '')}/api/v1/apps/${options.app}/environments/${options.environment}/guard-rollouts`;
  const token = options.controlPlane.brokerToken;
  const agent = secure
    ? new Agent({ keepAlive: true, ...secureTlsOptions(options.controlPlane.tls) })
    : undefined;
  const attempts = Math.max(1, Math.min(options.attempts ?? 3, 10));
  const retryDelay = options.retryDelayMs ?? 500;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  async function send(body: Uint8Array): Promise<Response> {
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'content-length': String(body.byteLength),
    };
    const signal = AbortSignal.timeout(timeoutMs);
    return agent
      ? httpsRequest(url, { method: 'POST', headers, body, signal }, agent)
      : fetch(url, { method: 'POST', headers, body, redirect: 'manual', signal });
  }

  return async (report) => {
    const reportId = report.reportId ?? randomBytes(16).toString('hex');
    if (!REPORT_ID.test(reportId)) {
      return { ok: false, detail: 'invalid reportId', reportId };
    }
    const body = new TextEncoder().encode(
      JSON.stringify({
        tenant: report.tenant,
        hook: report.hook,
        state: report.state,
        generation: report.generation,
        guards: report.guards ?? [],
        ...(report.message === undefined ? {} : { message: report.message }),
        reportId,
      }),
    );
    let detail = 'not sent';
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) {
        // oxlint-disable-next-line no-await-in-loop -- backoff between tries
        await sleep(retryDelay * 2 ** (attempt - 1));
      }
      let response: Response;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one try at a time, same reportId
        response = await send(body);
      } catch (error) {
        detail = `transport: ${error instanceof Error ? error.name : 'error'}`;
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- the answer of this try
      const code = await refusalCode(response);
      if (response.status === 201 || response.status === 200) {
        return { ok: true, recorded: response.status === 201, reportId };
      }
      detail = `HTTP ${response.status}${code === undefined ? '' : ` ${code}`}`;
      // A refusal (bad report, wrong scope or environment, a conflicting reportId) stays one.
      if (response.status < 500 && response.status !== 429) break;
    }
    return { ok: false, detail, reportId };
  };
}

async function refusalCode(response: Response): Promise<string | undefined> {
  try {
    const text = await response.text();
    if (text.length > 64 * 1024) return undefined;
    const parsed: unknown = JSON.parse(text);
    const code: unknown =
      typeof parsed === 'object' && parsed !== null
        ? (Reflect.get(parsed, 'code') ?? Reflect.get(parsed, 'error'))
        : undefined;
    return typeof code === 'string' && CODE.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * A reporter from `EACHFORM_STUDIO_URL`, `EACHFORM_STUDIO_BROKER_TOKEN`, `EACHFORM_APP` and
 * `EACHFORM_ENVIRONMENT` (and `EACHFORM_STUDIO_CA_FILE`'s contents as `ca`), or `undefined`
 * when any of the four is unset: reporting is then off and rollouts stay manual
 * (`eachform guard-rollout report`).
 *
 * @throws {EachformConfigError} when they are set but invalid
 */
export function guardRolloutReporterFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
  options: { readonly ca?: string } = {},
): GuardRolloutReporter | undefined {
  const url = env[STUDIO_ENV.url];
  const brokerToken = env[STUDIO_ENV.brokerToken];
  const app = env[GUARD_REPORT_ENV.app];
  const environment = env[GUARD_REPORT_ENV.environment];
  if (!url || !brokerToken || !app || !environment) return undefined;
  return guardRolloutReporter({
    controlPlane: {
      url,
      brokerToken,
      ...(options.ca === undefined ? {} : { tls: { ca: options.ca } }),
    },
    app,
    environment,
  });
}
