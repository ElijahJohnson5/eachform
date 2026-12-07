/**
 * The relay side of Studio authoring (ADR-0023, operations in `studio-authoring.ts`): single-use
 * Studio sessions from the host session (one to read, a fresh one to save a turn or request a
 * build), the control plane's tenant-scoped conversation, the engine's turn or draft build input
 * (ADR-0024), and a compare-and-set save. Refusals (409 with a code and a product-language
 * message) pass through; anything malformed from the control plane is `studio_unavailable`.
 * Turns with browser-made ids (E3-b: leased, streamed, stoppable) and direct edits are in
 * `studio-turns-relay.ts`. What each operation needs of its author is `authoringNeed`: a
 * publisher who may not draft lists, opens, checks and publishes saved drafts, and nothing else.
 */
import type { TrustedContext } from './context.ts';
import { readLimited } from './streams.ts';
import { readAuthoringBody, readConversation } from './studio-authoring.ts';
import type {
  AuthoringConversation,
  AuthoringOperation,
  StudioAuthoring,
} from './studio-authoring.ts';
import { previewPage } from './studio-preview-relay.ts';
import type { StudioPreviewSource } from './studio-preview.ts';
import { readRefusal } from './studio-publishing.ts';
import { readSavedDrafts } from './studio-saved-drafts.ts';
import type { StudioNeed, StudioSession } from './studio-session.ts';
import { readEditBody } from './studio-turn-input.ts';
import {
  CONTROL_PLANE_TIMEOUT_MS,
  failure,
  isFailure,
  readObject,
  type TurnRelay,
} from './studio-turn-save.ts';
import type { TurnStreams } from './studio-turn-stream.ts';
import { editTurn, modelTurn, stopTurn, turnEvents, turnStatus } from './studio-turns-relay.ts';

/** How long one turn without an id may take, model attempts included. */
const TURN_TIMEOUT_MS = 180_000;

export type { StudioSession } from './studio-session.ts';

export interface AuthoringRelayDeps {
  readonly request: Request;
  readonly operation: AuthoringOperation;
  readonly engine: StudioAuthoring;
  readonly open: (request: Request, need: StudioNeed) => Promise<StudioSession | Response>;
  readonly send: (
    method: 'GET' | 'POST',
    path: string,
    token: string,
    signal: AbortSignal,
    payload?: unknown,
  ) => Promise<Response>;
  readonly respond: (status: number, body: unknown) => Response;
  /** The events of turns running in this host (one registry per handler set). */
  readonly streams: TurnStreams;
  /** The host's live draft preview (E4); without it `preview` is not found. */
  readonly preview?: StudioPreviewSource | undefined;
}

async function emptyBody(request: Request): Promise<boolean> {
  try {
    return (await readLimited(request.body, 0)) !== undefined;
  } catch {
    return false;
  }
}

/** `Last-Event-ID` of a browser reattaching to a turn's events (0: from the start). */
function lastEventId(request: Request): number {
  const value = Number(request.headers.get('last-event-id') ?? '0');
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

const wantsEvents = (request: Request): boolean =>
  (request.headers.get('accept') ?? '').toLowerCase().includes('text/event-stream');

/**
 * What each authoring operation needs of its author (D8): reading a conversation or the saved
 * drafts needs a drafter or a publisher; checking a saved draft for publishing (its build) needs a
 * publisher; everything that changes a draft or runs a model is drafting. A live preview needs a
 * reader for the saved draft and a drafter for a running turn (`studio-preview-relay.ts`).
 */
export function authoringNeed(operation: AuthoringOperation): StudioNeed {
  switch (operation.kind) {
    case 'list':
    case 'show':
    case 'preview':
      return 'reader';
    case 'candidate':
      return 'publisher';
    default:
      return 'drafter';
  }
}

/** Why a build of draft `draftVersion` would not be what the person saw, if it would not. */
function pinRefusal(conversation: AuthoringConversation, draftVersion: number) {
  if (conversation.draft === null) {
    return { code: 'no_draft', message: 'This conversation has no saved draft to publish.' };
  }
  if (conversation.draft.version !== draftVersion) {
    return {
      code: 'stale_draft',
      message:
        'This draft changed after you opened it. Nothing was checked; review the latest draft, then publish it.',
    };
  }
  return undefined;
}

/**
 * The relay's calls for one request: a fresh session per write for the same tenant and actor as
 * the first (the host session may have changed meanwhile), with the same need, `detached` from the
 * browser request when the work outlives it.
 */
function relayFor(deps: AuthoringRelayDeps, context: TrustedContext, need: StudioNeed): TurnRelay {
  const { request } = deps;
  return {
    engine: deps.engine,
    context,
    send: deps.send,
    async session(detached) {
      const source = detached
        ? new Request(request.url, { method: 'GET', headers: request.headers })
        : request;
      const opened = await deps.open(source, need);
      if (opened instanceof Response) {
        const body = await readObject(opened).catch(() => undefined);
        return failure(opened.status, body ?? { code: 'studio_unavailable' });
      }
      return opened.context.tenantId === context.tenantId &&
        opened.context.actor.id === context.actor.id
        ? opened.token
        : failure(409, { code: 'studio_context_changed' });
    },
  };
}

/** One authoring request through the relay. */
export async function handleAuthoring(deps: AuthoringRelayDeps): Promise<Response> {
  const { request, operation, engine, send, respond, streams } = deps;
  if (operation.kind === 'preview') return previewPage(deps, operation.id);
  const reads =
    operation.kind === 'list' || operation.kind === 'show' || operation.kind === 'turnStatus';
  const bare = reads || operation.kind === 'turnEvents' || operation.kind === 'turnStop';
  const edit = operation.kind === 'edit' ? await readEditBody(request) : undefined;
  const body =
    bare || operation.kind === 'edit' ? undefined : await readAuthoringBody(request, operation);
  const valid = bare ? await emptyBody(request) : operation.kind === 'edit' ? !!edit : !!body;
  if (!valid) return respond(400, { code: 'bad_request' });
  const unavailable = () => respond(503, { code: 'studio_unavailable' });
  try {
    const need = authoringNeed(operation);
    const session = await deps.open(request, need);
    if (session instanceof Response) return session;
    const { context } = session;
    const relay = relayFor(deps, context, need);
    const call = (method: 'GET' | 'POST', path: string, payload?: unknown, token = session.token) =>
      send(
        method,
        path,
        token,
        AbortSignal.any([request.signal, AbortSignal.timeout(CONTROL_PLANE_TIMEOUT_MS)]),
        payload,
      );

    /** A control-plane answer: a refusal, a uniform 404, or the checked conversation. */
    const conversationOf = async (response: Response, id?: string) => {
      if (response.status === 409) {
        const refusal = readRefusal(await readObject(response));
        return refusal ? respond(409, refusal) : unavailable();
      }
      if (!response.ok) {
        await response.body?.cancel();
        return response.status === 404 ? respond(404, { code: 'not_found' }) : unavailable();
      }
      return readConversation(await readObject(response), context, id) ?? unavailable();
    };

    if (operation.kind === 'list') {
      const listed = await call('GET', 'conversations');
      if (!listed.ok) {
        await listed.body?.cancel();
        return listed.status === 404 ? respond(404, { code: 'not_found' }) : unavailable();
      }
      const drafts = readSavedDrafts(await readObject(listed), context);
      return drafts ? respond(200, drafts) : unavailable();
    }
    if (operation.kind === 'turnEvents') {
      return turnEvents(
        relay,
        streams,
        respond,
        operation.id,
        operation.turnId,
        lastEventId(request),
      );
    }
    if (operation.kind === 'turnStatus') {
      return await turnStatus(relay, streams, respond, operation.id, operation.turnId);
    }
    if (operation.kind === 'turnStop') {
      return await stopTurn(relay, streams, respond, operation.id, operation.turnId);
    }

    if (operation.kind === 'start' && body && ('feature' in body || 'start' in body)) {
      // Something new (ADR-0033): the control plane allocates the feature for the session's
      // tenant; the browser names neither the tenant nor the feature's identity.
      const what =
        'feature' in body
          ? { feature: body.feature }
          : { start: 'blank', ...(body.name === undefined ? {} : { name: body.name }) };
      const created = await conversationOf(
        await call('POST', 'conversations', {
          ...what,
          catalogDigest: engine.pins.catalog,
          contractDigest: engine.pins.contract,
        }),
      );
      return created instanceof Response ? created : respond(201, engine.view(created));
    }
    if (operation.kind === 'start') return respond(400, { code: 'bad_request' });

    const path = `conversations/${operation.id}`;
    const loaded = await conversationOf(await call('GET', path), operation.id);
    if (loaded instanceof Response) return loaded;
    if (operation.kind === 'show') return respond(200, engine.view(loaded));
    if (operation.kind === 'edit') {
      return edit
        ? await editTurn(relay, respond, loaded, edit)
        : respond(400, { code: 'bad_request' });
    }
    // A new feature's saves and builds name no base: the control plane checks it still has none.
    const blank = loaded.start === 'blank';

    if (operation.kind === 'candidate') {
      if (!body || !('draftVersion' in body)) return respond(400, { code: 'bad_request' });
      // The build is of exactly the saved draft the person saw, checked here before anything
      // else (the engine and the control plane check it again).
      const pinned = pinRefusal(loaded, body.draftVersion);
      if (pinned) return respond(409, pinned);
      const prepared = engine.prepareCandidate({
        conversation: loaded,
        draftVersion: body.draftVersion,
      });
      if (prepared.kind === 'refuse') return respond(409, prepared.refusal);
      const building = await relay.session(false);
      if (isFailure(building)) return respond(building.status, building.body);
      const build = blank ? { ...prepared.build, baseArtifactDigest: null } : prepared.build;
      const answered = await call('POST', `${path}/candidates`, build, building);
      const status = answered.status === 201 ? 201 : 200;
      const built = await conversationOf(answered, operation.id);
      return built instanceof Response ? built : respond(status, engine.view(built));
    }
    if (!body || !('message' in body)) return respond(400, { code: 'bad_request' });
    // A place is only ever one the engine offers (the host's authorable slots).
    if (body.place !== undefined && !(engine.places ?? []).includes(body.place)) {
      return respond(400, { code: 'bad_request' });
    }
    const place = body.place === undefined ? {} : { place: body.place };

    if (body.turnId !== undefined) {
      return await modelTurn(relay, streams, respond, {
        conversation: loaded,
        message: body.message,
        expectedVersion: body.expectedVersion,
        turnId: body.turnId,
        ...place,
        streamed: wantsEvents(request),
        after: lastEventId(request),
      });
    }

    // A turn without an id (an older browser or a script): answered once, not leased or streamed.
    // The save still names a turn, made here, because the control plane records what each saved
    // turn applied (its batches and their undo) under its id.
    const answer = await engine.respond({
      conversation: loaded,
      message: body.message,
      expectedVersion: body.expectedVersion,
      ...place,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]),
    });
    if (answer.kind === 'refuse') return respond(409, answer.refusal);
    const saving = await relay.session(false);
    if (isFailure(saving)) return respond(saving.status, saving.body);
    const save = {
      ...answer.save,
      ...(blank ? { baseArtifactDigest: null } : {}),
      turnId: crypto.randomUUID(),
    };
    const saved = await conversationOf(
      await call('POST', `${path}/turns`, save, saving),
      operation.id,
    );
    return saved instanceof Response ? saved : respond(201, engine.view(saved));
  } catch {
    return unavailable();
  }
}
