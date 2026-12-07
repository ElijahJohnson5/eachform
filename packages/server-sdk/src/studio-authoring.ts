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
 *   something new (ADR-0033; the control plane allocates a feature the tenant owns);
 * - `GET authoring/conversations/{id}`: the conversation, its turns and the last valid draft's
 *   preview;
 * - `POST authoring/conversations/{id}/turns` `{ message, expectedVersion, turnId?, place? }`: one
 *   turn (`place: { slot }`: the admin is adding to that slot of the page Studio was opened from,
 *   one of the engine's `places`);
 *   with a browser-made `turnId` (E3-b) it is leased, idempotent, and with `Accept:
 *   text/event-stream` streamed (`studio-turns-relay.ts`);
 * - `GET authoring/conversations/{id}/turns/{turnId}`: where a turn is (saved, running, failed,
 *   missing); `GET …/turns/{turnId}/events`: reattach to its events; `POST …/turns/{turnId}/stop`;
 * - `POST authoring/conversations/{id}/ops` `{ turnId, expectedVersion, ops | undo }`: a direct
 *   edit or an undo, without a model call;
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

/** Conversation and turn ids (a turn id is the browser's 128-bit random UUID). */
export const UUID: RegExp = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
/** A slot name (`job.details.sidebar`). */
const PLACE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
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
  /** The browser's id of the turn that stored it (E3-b), when it has one. */
  readonly turnId?: string | null;
}

/** A saved turn as the conversation's history keeps it (E3-b): what it changed, and undo facts. */
export interface AuthoringHistoryEntry {
  readonly turnId: string;
  /** `model`: an administrator's request; `edit`: a direct edit or an undo. */
  readonly kind: 'model' | 'edit';
  /** The conversation version it saved. */
  readonly version: number;
  /** Its changelog lines. */
  readonly changes: readonly string[];
  /** The turn it undid, if it is an undo. */
  readonly undoes: string | null;
  /** Whether it stored the batches that undo it. */
  readonly undoable: boolean;
}

/** What a saved turn records besides its messages (E3-b, ADR-0029). */
export interface AuthoringTurnFacts {
  readonly kind: 'model' | 'edit';
  /** The operation batches it applied (`{ opsVersion, ops }`), in order. */
  readonly batches: readonly JsonObject[];
  /** The batches that undo it, applied in order to the draft it saved; `null`: not undoable. */
  readonly inverse: readonly JsonObject[] | null;
  /** Its changelog lines, in the administrator's words. */
  readonly changes: readonly string[];
  /** The turn it undoes (an undo), else `null`. */
  readonly undoes: string | null;
}

/** What the engine reports while a turn runs (streamed to the browser as provisional). */
export type AuthoringStreamEvent =
  | { readonly kind: 'status'; readonly text: string }
  | {
      readonly kind: 'ops';
      /** Changelog lines of the batch just applied. */
      readonly lines: readonly string[];
      /** The provisional draft's plan digest (it belongs to no saved version). */
      readonly planDigest: string;
      /** The provisional draft's preview (as the view's `draft.preview`). */
      readonly preview: JsonObject | null;
    };

/** A direct edit (E3-b): operations from the preview, or the undo of an earlier turn. */
export type AuthoringEdit =
  | { readonly ops: unknown }
  | {
      readonly undo: {
        readonly turnId: string;
        /** The undone turn's inverse batches, as the control plane stored them. */
        readonly inverse: readonly unknown[];
        readonly changes: readonly string[];
      };
    };

/** The last valid draft of a conversation, pinned to its base, catalog and contract. */
export interface AuthoringDraftRecord {
  readonly version: number;
  readonly plan: JsonObject;
  readonly planDigest: string;
  readonly manifestDigest: string;
  readonly briefDigest: string;
}

/**
 * What a new feature's conversation carries as its base (ADR-0033): it starts from nothing. An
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
   * `blank`: a new feature the tenant owns that has never been published (ADR-0033); its `base`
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
  /** Its saved turns with ids, oldest first (E3-b; absent from an older control plane). */
  readonly history?: readonly AuthoringHistoryEntry[];
}

/** One turn to save (compare-and-set on `expectedVersion` and the base). */
export interface AuthoringSave {
  readonly expectedVersion: number;
  /** `null` for a new feature (`start: "blank"`), which has no base. */
  readonly baseArtifactDigest: string | null;
  readonly state: ConversationState;
  /** The administrator's request; `null` for a direct edit. */
  readonly message: { readonly text: string } | null;
  /** Studio's reply, or for a direct edit the edit (`kind: "edit"`, stored as the admin's). */
  readonly reply: { readonly kind: string; readonly body: JsonObject };
  readonly draft: Omit<AuthoringDraftRecord, 'version'> | null;
  /** What the turn applied and how to undo it (E3-b). */
  readonly turn?: AuthoringTurnFacts;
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
  /**
   * The host slots a draft may put a panel in (authorable slots of the pinned catalog): where
   * "Add something here" can draft. Absent: none.
   */
  readonly places?: readonly string[];
  /** One administrator turn, or a refusal (stale draft or base, turn limit, …) before any model call. */
  readonly respond: (input: {
    readonly conversation: AuthoringConversation;
    readonly message: string;
    readonly expectedVersion: number;
    /** The slot the admin is adding to (one of `places`): the draft goes there. */
    readonly place?: string;
    readonly signal: AbortSignal;
    /** Reports applied batches and progress while the turn runs (provisional, unsaved). */
    readonly onEvent?: (event: AuthoringStreamEvent) => void;
  }) => Promise<AuthoringResponse>;
  /**
   * A direct edit or an undo (E3-b): applied to the conversation's latest saved draft (operations
   * address stable ids, so an edit made on an older version is rebased), without a model call.
   */
  readonly edit?: (input: {
    readonly conversation: AuthoringConversation;
    readonly expectedVersion: number;
    readonly edit: AuthoringEdit;
  }) => AuthoringResponse;
  /**
   * A turn whose save lost compare-and-set, re-applied once onto the newer saved draft in
   * `conversation` (its changes then say so), or refused when it no longer applies.
   */
  readonly rebase?: (input: {
    readonly conversation: AuthoringConversation;
    readonly save: AuthoringSave;
  }) => AuthoringResponse;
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
  /** The tenant's saved drafts waiting to be published (`studio-saved-drafts.ts`). */
  | { readonly kind: 'list' }
  | { readonly kind: 'start' }
  | { readonly kind: 'show'; readonly id: string }
  | { readonly kind: 'turn'; readonly id: string }
  | { readonly kind: 'candidate'; readonly id: string }
  | { readonly kind: 'edit'; readonly id: string }
  /** Live read-only preview of one draft page (E4, `studio-preview-relay.ts`). */
  | { readonly kind: 'preview'; readonly id: string }
  | {
      readonly kind: 'turnStatus' | 'turnEvents' | 'turnStop';
      readonly id: string;
      readonly turnId: string;
    };

/** The authoring operation of a browser request, or `undefined`. */
export function authoringOperation(
  method: string,
  segments: readonly string[],
): AuthoringOperation | undefined {
  const [surface, collection, id, action, turnId, more] = segments;
  if (surface !== 'authoring' || collection !== 'conversations') return undefined;
  if (method === 'POST' && segments.length === 2) return { kind: 'start' };
  if (method === 'GET' && segments.length === 2) return { kind: 'list' };
  if (!id || !UUID.test(id)) return undefined;
  if (action === 'turns' && turnId !== undefined) {
    if (!UUID.test(turnId) || segments.length > 6) return undefined;
    if (method === 'GET' && more === undefined) return { kind: 'turnStatus', id, turnId };
    if (method === 'GET' && more === 'events') return { kind: 'turnEvents', id, turnId };
    if (method === 'POST' && more === 'stop') return { kind: 'turnStop', id, turnId };
    return undefined;
  }
  if (method === 'POST' && segments.length === 4 && action === 'ops') return { kind: 'edit', id };
  if (method === 'POST' && segments.length === 4 && action === 'preview') {
    return { kind: 'preview', id };
  }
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
  | {
      readonly message: string;
      readonly expectedVersion: number;
      readonly turnId?: string;
      readonly place?: string;
    }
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
    const { message, expectedVersion, turnId, place: placed } = value;
    // `place: { slot }` only (a primitive name; the relay checks it is one of the engine's).
    const slot = isJsonObject(placed) ? placed['slot'] : undefined;
    const place =
      isJsonObject(placed) &&
      Object.keys(placed).join(',') === 'slot' &&
      typeof slot === 'string' &&
      slot.length <= 64 &&
      PLACE.test(slot)
        ? slot
        : undefined;
    if ('place' in value && place === undefined) return undefined;
    const rest = keys.replace(/(^|,)place(?=,|$)/, '').replace(/^,/, '');
    const identified = rest === 'expectedVersion,message,turnId';
    if (identified && !(typeof turnId === 'string' && UUID.test(turnId))) return undefined;
    return (rest === 'expectedVersion,message' || identified) &&
      typeof message === 'string' &&
      message.trim().length > 0 &&
      message.length <= MAX_AUTHOR_MESSAGE &&
      typeof expectedVersion === 'number' &&
      Number.isSafeInteger(expectedVersion) &&
      expectedVersion >= 0
      ? {
          message,
          expectedVersion,
          ...(identified && typeof turnId === 'string' ? { turnId } : {}),
          ...(place === undefined ? {} : { place }),
        }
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
  const { seq, author, kind, body, version, turnId } = value;
  return count(seq) &&
    (author === 'admin' || author === 'studio') &&
    typeof kind === 'string' &&
    CODE.test(kind) &&
    isJsonObject(body) &&
    count(version) &&
    (turnId === undefined || turnId === null || (typeof turnId === 'string' && UUID.test(turnId)))
    ? { seq, author, kind, body, version, ...(typeof turnId === 'string' ? { turnId } : {}) }
    : undefined;
}

const MAX_CHANGE_LINES = 200;
const MAX_CHANGE_LINE = 600;

function readLines(value: unknown): string[] | undefined {
  return Array.isArray(value) &&
    value.length <= MAX_CHANGE_LINES &&
    value.every((line) => typeof line === 'string' && line.length <= MAX_CHANGE_LINE)
    ? value.filter((line): line is string => typeof line === 'string')
    : undefined;
}

function readHistory(value: unknown): AuthoringHistoryEntry[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_TURNS) return undefined;
  const entries: AuthoringHistoryEntry[] = [];
  for (const item of value) {
    if (!isJsonObject(item)) return undefined;
    const { turnId, kind, version, undoes, undoable } = item;
    const changes = readLines(item['changes']);
    if (
      typeof turnId !== 'string' ||
      !UUID.test(turnId) ||
      (kind !== 'model' && kind !== 'edit') ||
      !count(version) ||
      !changes ||
      !(undoes === null || (typeof undoes === 'string' && UUID.test(undoes))) ||
      typeof undoable !== 'boolean'
    ) {
      return undefined;
    }
    entries.push({ turnId, kind, version, changes, undoes, undoable });
  }
  return entries;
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
  const history = readHistory(value['history']);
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
    candidates === undefined ||
    history === undefined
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
    history,
  };
}
