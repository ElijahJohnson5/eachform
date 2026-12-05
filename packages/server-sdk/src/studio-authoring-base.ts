/**
 * The base of a Studio conversation and the installation now, as the control plane reports them
 * (ADR-0025), checked by the relay. A provider base is known to the host's engine by its own
 * plans, or comes with the plan its offer carried (ADR-0030; the engine re-lowers it and checks it
 * lowers to the base's manifest before use); a base the tenant published from an earlier Studio conversation comes with the saved
 * plan its build was made from (selected by the installed artifact and checked against the
 * recorded lineage in the control plane; the engine re-lowers it before use), or with the
 * control plane's refusal when that lineage is missing or does not match.
 */
import { isJsonObject, type JsonObject } from './json-data.ts';
import type { StudioRefusal } from './studio-publishing.ts';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_TEXT = 2000;
const MAX_VERSION = 64;

/** Where a base revision came from. */
export type BaseOrigin =
  | { readonly kind: 'provider' }
  | {
      readonly kind: 'studio_draft';
      /** The conversation and draft version whose build is installed. */
      readonly conversation: string;
      readonly draftVersion: number;
      /** The recorded lineage: the saved plan's digest and its lowered manifest's digest. */
      readonly planDigest: string;
      readonly manifestDigest: string;
    };

/** The installed revision a conversation refines, pinned when it started. */
export interface AuthoringBase {
  readonly version: string;
  readonly artifactDigest: string;
  readonly manifestDigest: string;
  /** When that revision last became the installed one (RFC 3339), `null` if it no longer is. */
  readonly installedAt: string | null;
  readonly origin: BaseOrigin;
  /**
   * A Studio-published base's saved plan, when its lineage checked; a provider base's offered
   * plan, when its offer carried one (ADR-0030); else `null`.
   */
  readonly plan: JsonObject | null;
  /** Why a Studio-published base's lineage cannot be used (missing, mismatched, other pins). */
  readonly problem: StudioRefusal | null;
}

/** How the installation came to be what it is now. */
export type InstallCause =
  | 'published'
  | 'restored'
  | 'provider_restored'
  | 'provider_disabled'
  | 'provider_installed';

const CAUSES: ReadonlySet<string> = new Set([
  'published',
  'restored',
  'provider_restored',
  'provider_disabled',
  'provider_installed',
]);

/** The tenant's installation of the feature now. */
export interface AuthoringInstalled {
  readonly artifactDigest: string;
  readonly version: string;
  readonly origin:
    | { readonly kind: 'provider' }
    | { readonly kind: 'studio_draft'; readonly draftVersion: number };
  readonly cause: InstallCause;
}

const digest = (value: unknown): value is string => typeof value === 'string' && DIGEST.test(value);
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
const version = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_VERSION;

function readOrigin(value: unknown): BaseOrigin | undefined {
  if (!isJsonObject(value)) return undefined;
  const keys = Object.keys(value).toSorted().join(',');
  if (value['kind'] === 'provider') return keys === 'kind' ? { kind: 'provider' } : undefined;
  const { conversation, draftVersion, planDigest, manifestDigest } = value;
  return value['kind'] === 'studio_draft' &&
    keys === 'conversation,draftVersion,kind,manifestDigest,planDigest' &&
    typeof conversation === 'string' &&
    UUID.test(conversation) &&
    count(draftVersion) &&
    digest(planDigest) &&
    digest(manifestDigest)
    ? { kind: 'studio_draft', conversation, draftVersion, planDigest, manifestDigest }
    : undefined;
}

function readProblem(value: unknown): StudioRefusal | null | undefined {
  if (value === null) return null;
  if (!isJsonObject(value)) return undefined;
  const { code, message } = value;
  return typeof code === 'string' &&
    CODE.test(code) &&
    typeof message === 'string' &&
    message.length > 0 &&
    message.length <= MAX_TEXT
    ? { code, message }
    : undefined;
}

/** A conversation's base, checked; `undefined` when anything is malformed or inconsistent. */
export function readBase(value: unknown): AuthoringBase | undefined {
  if (!isJsonObject(value)) return undefined;
  const { artifactDigest, manifestDigest, installedAt, plan } = value;
  const origin = readOrigin(value['origin']);
  const problem = readProblem(value['problem']);
  if (
    !version(value['version']) ||
    !digest(artifactDigest) ||
    !digest(manifestDigest) ||
    !(installedAt === null || (typeof installedAt === 'string' && installedAt.length <= 64)) ||
    !origin ||
    problem === undefined ||
    !(plan === null || isJsonObject(plan))
  ) {
    return undefined;
  }
  // A problem only for a Studio-published base, and never with a plan.
  if (origin.kind === 'provider' ? problem !== null : plan !== null && problem) {
    return undefined;
  }
  if (origin.kind === 'studio_draft' && origin.manifestDigest !== manifestDigest) return undefined;
  return {
    version: value['version'],
    artifactDigest,
    manifestDigest,
    installedAt,
    origin,
    plan,
    problem,
  };
}

/** The installation now: checked, `null` when not installed, `undefined` when malformed. */
export function readInstalled(value: unknown): AuthoringInstalled | null | undefined {
  if (value === null) return null;
  if (!isJsonObject(value)) return undefined;
  const { artifactDigest, cause, origin } = value;
  if (
    !digest(artifactDigest) ||
    !version(value['version']) ||
    typeof cause !== 'string' ||
    !CAUSES.has(cause) ||
    !isJsonObject(origin)
  ) {
    return undefined;
  }
  let checked: AuthoringInstalled['origin'];
  if (origin['kind'] === 'provider') checked = { kind: 'provider' };
  else if (origin['kind'] === 'studio_draft' && count(origin['draftVersion'])) {
    checked = { kind: 'studio_draft', draftVersion: origin['draftVersion'] };
  } else return undefined;
  return {
    artifactDigest,
    version: value['version'],
    origin: checked,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked against CAUSES
    cause: cause as InstallCause,
  };
}
