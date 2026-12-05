/**
 * Studio conversational authoring through the host relay (ADR-0023). The browser sends only an
 * administrator's message and the draft version it saw; the relay resolves the host actor and
 * tenant (never from the browser), loads the tenant's conversation from the control plane, asks
 * the host's authoring engine for one turn (the engine calls the model adapter and the plan
 * checker server-side), and saves the turn back with compare-and-set on the conversation version
 * and the installed base. Model output can only become a draft: nothing here publishes or
 * installs.
 *
 * Operations (relative to the Studio route):
 *
 * - `POST authoring/conversations` `{ feature }`: start refining an installed feature (or continue
 *   a feature of the tenant's own that was never published), or `{ start: "blank", name? }`: start
 *   something new (ADR-0030; the control plane allocates a feature the tenant owns);
 * - `GET authoring/conversations/{id}`: the conversation, its turns and the last valid draft's
 *   preview;
 * - `POST authoring/conversations/{id}/turns` `{ message, expectedVersion }`: one turn;
 * - `POST authoring/conversations/{id}/candidates` `{ draftVersion }`: build the saved draft for
 *   review (ADR-0024, `studio-candidates.ts`).
 *
 * Another tenant's conversation id is a uniform 404 (the control plane scopes every lookup).
 */
import type { TrustedContext } from './context.ts';
import { isJsonObject, type JsonObject } from './json-data.ts';
import { declaresMoreThan, readLimited } from './streams.ts';
import { readBase, readInstalled } from './studio-authoring-base.ts';
import type { AuthoringBase, AuthoringInstalled } from './studio-authoring-base.ts';
import { readCandidates } from './studio-candidates.ts';
import type { AuthoringCandidateRecord, AuthoringCandidateResponse } from './studio-candidates.ts';
import type { StudioRefusal } from './studio-publishing.ts';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_REQUEST_BYTES = 8 * 1024;
/** Longest administrator message. */
export const MAX_AUTHOR_MESSAGE = 2000;
/** A conversation carries its turns and one draft plan (≤ 64 KiB). */
export const MAX_CONVERSATION_BYTES: number = 512 * 1024;
const MAX_TURNS = 128;
const MAX_NAME = 200;

export type ConversationState = 'open' | 'clarifying' | 'previewing';

/** One stored turn (bodies are the engine's own JSON, bounded by the control plane). */
export interface AuthoringTurnRecord {
  readonly seq: number;
  readonly author: 'admin' | 'studio';
  readonly kind: string;
  readonly body: JsonObject;
  readonly version: number;
}

/** The last valid draft of a conversation, pinned to its base, catalog and contract. */
export interface AuthoringDraftRecord {
  readonly version: number;
  readonly plan: JsonObject;
  readonly planDigest: string;
  readonly manifestDigest: string;
  readonly briefDigest: string;
}

/**
 * What a new feature's conversation carries as its base (ADR-0030): it starts from nothing. An
 * engine that does not know `start: "blank"` finds no plan for it and refuses, so nothing is
 * drafted against a made-up revision.
 */
export const BLANK_BASE: AuthoringBase = {
  version: '0.0.0',
  artifactDigest: `sha256:${'0'.repeat(64)}`,
  manifestDigest: `sha256:${'0'.repeat(64)}`,
  installedAt: null,
  origin: { kind: 'provider' },
  plan: null,
  problem: null,
};

/** A conversation as the control plane returns it, checked by the relay. */
export interface AuthoringConversation {
  readonly id: string;
  readonly tenant: string;
  readonly feature: string;
  readonly version: number;
  readonly state: ConversationState;
  /**
   * `blank`: a new feature the tenant owns that has never been published (ADR-0030); its `base`
   * is {@link BLANK_BASE} and its saves and builds name no base. Absent: `installed`.
   */
  readonly start?: 'installed' | 'blank';
  /** A tenant's own feature's display name (absent or `null`: a provider feature). */
  readonly name?: string | null;
  /** Who owns the feature: the tenant (made in Studio) or the provider. Absent: provider. */
  readonly owner?: 'tenant' | 'provider';
  /**
   * The preview fixtures the control plane supplies for the conversation (the base's, or for a
   * new feature, sample people and context from the provider's offers); `null` when it has none.
   */
  readonly fixtures?: JsonObject | null;
  /** The installed revision it refines (ADR-0025: with the plan of a Studio-published one). */
  readonly base: AuthoringBase;
  /** The tenant's installation of the feature now (`null`: no longer installed or turned off). */
  readonly installed: AuthoringInstalled | null;
  readonly pins: { readonly catalog: string; readonly contract: string };
  readonly authorTurns: number;
  readonly maxAuthorTurns: number;
  readonly turns: readonly AuthoringTurnRecord[];
  readonly draft: AuthoringDraftRecord | null;
  /** Builds of its drafts, newest first (ADR-0024). */
  readonly candidates: readonly AuthoringCandidateRecord[];
}

/** One turn to save (compare-and-set on `expectedVersion` and the base). */
export interface AuthoringSave {
  readonly expectedVersion: number;
  /** `null` for a new feature (`start: "blank"`), which has no base. */
  readonly baseArtifactDigest: string | null;
  readonly state: ConversationState;
  readonly message: { readonly text: string };
  readonly reply: { readonly kind: string; readonly body: JsonObject };
  readonly draft: Omit<AuthoringDraftRecord, 'version'> | null;
}

export type AuthoringResponse =
  | { readonly kind: 'save'; readonly save: AuthoringSave }
  | { readonly kind: 'refuse'; readonly refusal: StudioRefusal };

/**
 * The host's authoring engine (`@eachform/authoring` implements it). It runs in the host
 * server: the model adapter and the plan checker never see the browser or the broker token.
 */
export interface StudioAuthoring {
  /** The catalog and contract digests drafts are pinned to. */
  readonly pins: { readonly catalog: string; readonly contract: string };
  /** What the browser sees of a conversation (re-checks and lowers the stored draft). */
  readonly view: (conversation: AuthoringConversation) => JsonObject;
  /** One administrator turn, or a refusal (stale draft or base, turn limit, …) before any model call. */
  readonly respond: (input: {
    readonly conversation: AuthoringConversation;
    readonly message: string;
    readonly expectedVersion: number;
    readonly signal: AbortSignal;
  }) => Promise<AuthoringResponse>;
  /**
   * The build input of the conversation's saved draft `draftVersion` (ADR-0024): re-checked
   * against the current catalog and contract and lowered, or a refusal (stale draft or base,
   * changed catalog, failed checks) before anything is sent.
   */
  readonly prepareCandidate: (input: {
    readonly conversation: AuthoringConversation;
    readonly draftVersion: number;
  }) => AuthoringCandidateResponse;
}

export type AuthoringOperation =
  | { readonly kind: 'start' }
  | { readonly kind: 'show'; readonly id: string }
  | { readonly kind: 'turn'; readonly id: string }
  | { readonly kind: 'candidate'; readonly id: string };

/** The authoring operation of a browser request, or `undefined`. */
export function authoringOperation(
  method: string,
  segments: readonly string[],
): AuthoringOperation | undefined {
  const [surface, collection, id, action] = segments;
  if (surface !== 'authoring' || collection !== 'conversations') return undefined;
  if (method === 'POST' && segments.length === 2) return { kind: 'start' };
  if (!id || !UUID.test(id)) return undefined;
  if (method === 'GET' && segments.length === 3) return { kind: 'show', id };
  if (method === 'POST' && segments.length === 4 && action === 'turns') return { kind: 'turn', id };
  if (method === 'POST' && segments.length === 4 && action === 'candidates') {
    return { kind: 'candidate', id };
  }
  return undefined;
}

/** The exact JSON body of a start or turn request; `undefined` when anything else is sent. */
export async function readAuthoringBody(
  request: Request,
  operation: AuthoringOperation,
): Promise<
  | { readonly feature: string }
  | { readonly start: 'blank'; readonly name?: string }
  | { readonly message: string; readonly expectedVersion: number }
  | { readonly draftVersion: number }
  | undefined
> {
  if (declaresMoreThan(request.headers.get('content-length'), MAX_REQUEST_BYTES)) return undefined;
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type)) return undefined;
  try {
    const bytes = await readLimited(request.body, MAX_REQUEST_BYTES);
    if (!bytes) return undefined;
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!isJsonObject(value)) return undefined;
    const keys = Object.keys(value).toSorted().join(',');
    if (operation.kind === 'start' && value['start'] === 'blank') {
      const name = value['name'];
      if (keys === 'start') return { start: 'blank' };
      // The control plane decides what a name is (1 to 80 characters); this only bounds it.
      return keys === 'name,start' &&
        typeof name === 'string' &&
        name.length > 0 &&
        name.length <= MAX_NAME
        ? { start: 'blank', name }
        : undefined;
    }
    if (operation.kind === 'start') {
      const feature = value['feature'];
      return keys === 'feature' &&
        typeof feature === 'string' &&
        feature.length <= 80 &&
        SLUG.test(feature)
        ? { feature }
        : undefined;
    }
    if (operation.kind === 'candidate') {
      const draftVersion = value['draftVersion'];
      return keys === 'draftVersion' &&
        typeof draftVersion === 'number' &&
        Number.isSafeInteger(draftVersion) &&
        draftVersion >= 1
        ? { draftVersion }
        : undefined;
    }
    const { message, expectedVersion } = value;
    return keys === 'expectedVersion,message' &&
      typeof message === 'string' &&
      message.trim().length > 0 &&
      message.length <= MAX_AUTHOR_MESSAGE &&
      typeof expectedVersion === 'number' &&
      Number.isSafeInteger(expectedVersion) &&
      expectedVersion >= 0
      ? { message, expectedVersion }
      : undefined;
  } catch {
    return undefined;
  }
}

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const digest = (value: unknown): value is string => typeof value === 'string' && DIGEST.test(value);

function readTurn(value: unknown): AuthoringTurnRecord | undefined {
  if (!isJsonObject(value)) return undefined;
  const { seq, author, kind, body, version } = value;
  return count(seq) &&
    (author === 'admin' || author === 'studio') &&
    typeof kind === 'string' &&
    CODE.test(kind) &&
    isJsonObject(body) &&
    count(version)
    ? { seq, author, kind, body, version }
    : undefined;
}

function readDraft(value: unknown): AuthoringDraftRecord | null | undefined {
  if (value === null) return null;
  if (!isJsonObject(value)) return undefined;
  const { version, plan, planDigest, manifestDigest, briefDigest } = value;
  return count(version) &&
    isJsonObject(plan) &&
    digest(planDigest) &&
    digest(manifestDigest) &&
    digest(briefDigest)
    ? { version, plan, planDigest, manifestDigest, briefDigest }
    : undefined;
}

/** What a conversation says of how it started and what it starts from; `undefined` if malformed. */
function readExtras(
  value: JsonObject,
): Pick<AuthoringConversation, 'start' | 'name' | 'owner' | 'fixtures'> | undefined {
  const { start, name, owner, fixtures } = value;
  if (
    !(start === undefined || start === 'installed' || start === 'blank') ||
    !(
      name === undefined ||
      name === null ||
      (typeof name === 'string' && name.length > 0 && name.length <= MAX_NAME)
    ) ||
    !(owner === undefined || owner === 'tenant' || owner === 'provider') ||
    !(fixtures === undefined || fixtures === null || isJsonObject(fixtures)) ||
    (start === 'blank' && owner !== 'tenant')
  ) {
    return undefined;
  }
  return {
    ...(start === undefined ? {} : { start }),
    ...(name === undefined ? {} : { name }),
    ...(owner === undefined ? {} : { owner }),
    ...(fixtures === undefined ? {} : { fixtures }),
  };
}

/**
 * A control-plane conversation, checked: for the host's own tenant, the asked id (when given) and
 * every member of the expected shape. `undefined` for anything else.
 */
export function readConversation(
  value: JsonObject | undefined,
  context: TrustedContext,
  id?: string,
): AuthoringConversation | undefined {
  if (!value) return undefined;
  const { tenant, feature, version, state, pins, authorTurns, maxAuthorTurns } = value;
  const extras = readExtras(value);
  if (!extras) return undefined;
  const base =
    extras.start === 'blank' && value['base'] === null ? BLANK_BASE : readBase(value['base']);
  const installed = readInstalled(value['installed']);
  const turns = Array.isArray(value['turns']) ? value['turns'].map(readTurn) : [];
  const draft = readDraft(value['draft']);
  const candidates = readCandidates(value['candidates']);
  const conversationId = value['id'];
  if (
    typeof conversationId !== 'string' ||
    !UUID.test(conversationId) ||
    (id !== undefined && conversationId !== id) ||
    tenant !== context.tenantId ||
    typeof feature !== 'string' ||
    !SLUG.test(feature) ||
    !count(version) ||
    (state !== 'open' && state !== 'clarifying' && state !== 'previewing') ||
    !base ||
    installed === undefined ||
    !isJsonObject(pins) ||
    !digest(pins['catalog']) ||
    !digest(pins['contract']) ||
    !count(authorTurns) ||
    !count(maxAuthorTurns) ||
    !Array.isArray(value['turns']) ||
    turns.length > MAX_TURNS ||
    draft === undefined ||
    candidates === undefined
  ) {
    return undefined;
  }
  const checkedTurns: AuthoringTurnRecord[] = [];
  for (const turn of turns) {
    if (!turn) return undefined;
    checkedTurns.push(turn);
  }
  // A new feature starts from nothing; once published (installed), the engine refuses it as stale.
  if (extras.start === 'blank' && base !== BLANK_BASE) return undefined;
  return {
    id: conversationId,
    tenant,
    feature,
    version,
    state,
    ...extras,
    base,
    installed,
    pins: { catalog: pins['catalog'], contract: pins['contract'] },
    authorTurns,
    maxAuthorTurns,
    turns: checkedTurns,
    draft,
    candidates,
  };
}
