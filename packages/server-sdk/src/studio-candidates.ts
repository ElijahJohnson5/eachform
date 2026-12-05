/**
 * Studio draft builds through the host relay (ADR-0024). The browser names only the draft version
 * it saw; the relay loads the tenant's conversation, asks the host's authoring engine to re-check
 * that exact saved draft against the current catalog and contract and lower it with the plan
 * builder, and hands the control plane the pinned build input. The control plane builds it in the
 * tenant's scope; review, provider approval and rollback reuse the publishing operations.
 *
 * Operation: `POST authoring/conversations/{id}/candidates` `{ draftVersion }`.
 */
import { isJsonObject, type JsonObject } from './json-data.ts';
import type { StudioRefusal } from './studio-publishing.ts';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_REASON = 2000;
/** Builds a conversation view lists. */
export const MAX_CANDIDATES = 10;

export type CandidateState = 'building' | 'ready' | 'failed';

/** One build of a saved draft, as the control plane reports it. */
export interface AuthoringCandidateRecord {
  readonly id: string;
  readonly draftVersion: number;
  readonly planDigest: string;
  readonly manifestDigest: string;
  readonly state: CandidateState;
  readonly build: { readonly id: string; readonly state: string };
  readonly artifactDigest: string | null;
  readonly reportDigest: string | null;
  /** The offer a ready build became (preview and request it with the publishing operations). */
  readonly offer: string | null;
  readonly code: string | null;
  readonly reason: string | null;
  /** The newest publication request for the build (the control plane's Studio state). */
  readonly publication: JsonObject | null;
}

/** What the engine hands the control plane to build (every digest pinned). */
export interface AuthoringCandidateBuild {
  readonly draftVersion: number;
  readonly planDigest: string;
  readonly manifestDigest: string;
  /** `null` for a draft of a new feature (no base, ADR-0030). */
  readonly baseArtifactDigest: string | null;
  readonly catalogDigest: string;
  readonly contractDigest: string;
  /** The lowered declarative `source-bundle`. */
  readonly source: JsonObject;
  /** The feature's synthetic preview fixtures. */
  readonly fixtures: JsonObject;
}

export type AuthoringCandidateResponse =
  | { readonly kind: 'build'; readonly build: AuthoringCandidateBuild }
  | { readonly kind: 'refuse'; readonly refusal: StudioRefusal };

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const digest = (value: unknown): value is string => typeof value === 'string' && DIGEST.test(value);
const digestOrNull = (value: unknown): value is string | null => value === null || digest(value);

function readOne(value: unknown): AuthoringCandidateRecord | undefined {
  if (!isJsonObject(value)) return undefined;
  const { id, draftVersion, planDigest, manifestDigest, state, build, artifactDigest } = value;
  const { reportDigest, offer, code, reason, publication } = value;
  if (
    typeof id !== 'string' ||
    !UUID.test(id) ||
    !count(draftVersion) ||
    !digest(planDigest) ||
    !digest(manifestDigest) ||
    (state !== 'building' && state !== 'ready' && state !== 'failed') ||
    !isJsonObject(build) ||
    typeof build['id'] !== 'string' ||
    !UUID.test(build['id']) ||
    typeof build['state'] !== 'string' ||
    !CODE.test(build['state']) ||
    !digestOrNull(artifactDigest) ||
    !digestOrNull(reportDigest) ||
    !(offer === null || (typeof offer === 'string' && UUID.test(offer))) ||
    !(code === null || (typeof code === 'string' && CODE.test(code))) ||
    !(reason === null || (typeof reason === 'string' && reason.length <= MAX_REASON)) ||
    !(publication === null || isJsonObject(publication))
  ) {
    return undefined;
  }
  return {
    id,
    draftVersion,
    planDigest,
    manifestDigest,
    state,
    build: { id: build['id'], state: build['state'] },
    artifactDigest,
    reportDigest,
    offer,
    code,
    reason,
    publication,
  };
}

/** A conversation's builds, checked; `undefined` when any is malformed. Absent: none. */
export function readCandidates(value: unknown): AuthoringCandidateRecord[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_CANDIDATES) return undefined;
  const out: AuthoringCandidateRecord[] = [];
  for (const item of value) {
    const candidate = readOne(item);
    if (!candidate) return undefined;
    out.push(candidate);
  }
  return out;
}
