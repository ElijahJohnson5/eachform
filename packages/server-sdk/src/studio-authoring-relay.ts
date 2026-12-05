/**
 * The relay side of Studio authoring (ADR-0023, operations in `studio-authoring.ts`): single-use
 * Studio sessions from the host session (one to read, a fresh one to save a turn or request a
 * build), the control plane's tenant-scoped conversation, the engine's turn or draft build input
 * (ADR-0024), and a compare-and-set save. Refusals (409 with a code and a product-language
 * message) pass through; anything malformed from the control plane is `studio_unavailable`.
 */
import type { TrustedContext } from './context.ts';
import { isJsonObject, type JsonObject } from './json-data.ts';
import { readLimited } from './streams.ts';
import { MAX_CONVERSATION_BYTES, readAuthoringBody, readConversation } from './studio-authoring.ts';
import type { AuthoringOperation, StudioAuthoring } from './studio-authoring.ts';
import { readRefusal } from './studio-publishing.ts';

/** How long one turn may take, model attempts included. */
const TURN_TIMEOUT_MS = 180_000;
/** Each control-plane call of a turn. */
const CONTROL_PLANE_TIMEOUT_MS = 5_000;

export interface StudioSession {
  readonly context: TrustedContext;
  /** Whether the host lets this person publish and restore (`resolveAuthor`). */
  readonly canPublish: boolean;
  readonly token: string;
  readonly signal: AbortSignal;
}

export interface AuthoringRelayDeps {
  readonly request: Request;
  readonly operation: AuthoringOperation;
  readonly engine: StudioAuthoring;
  readonly open: (request: Request) => Promise<StudioSession | Response>;
  readonly send: (
    method: 'GET' | 'POST',
    path: string,
    token: string,
    signal: AbortSignal,
    payload?: unknown,
  ) => Promise<Response>;
  readonly respond: (status: number, body: unknown) => Response;
}

async function readObject(response: Response): Promise<JsonObject | undefined> {
  const bytes = await readLimited(response.body, MAX_CONVERSATION_BYTES);
  if (!bytes) return undefined;
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  return isJsonObject(value) ? value : undefined;
}

async function emptyBody(request: Request): Promise<boolean> {
  try {
    return (await readLimited(request.body, 0)) !== undefined;
  } catch {
    return false;
  }
}

/** One authoring request through the relay. */
export async function handleAuthoring(deps: AuthoringRelayDeps): Promise<Response> {
  const { request, operation, engine, send, respond } = deps;
  const body = operation.kind === 'show' ? undefined : await readAuthoringBody(request, operation);
  if (operation.kind === 'show' ? !(await emptyBody(request)) : !body) {
    return respond(400, { code: 'bad_request' });
  }
  const unavailable = () => respond(503, { code: 'studio_unavailable' });
  try {
    const session = await deps.open(request);
    if (session instanceof Response) return session;
    const { context } = session;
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
    // A new feature's saves and builds name no base: the control plane checks it still has none.
    const blank = loaded.start === 'blank';

    // A Studio session is single-use: a write takes a fresh one, for the same tenant and actor
    // (the host session may have changed meanwhile).
    const reopen = async () => {
      const saving = await deps.open(request);
      if (saving instanceof Response) return saving;
      return saving.context.tenantId === context.tenantId &&
        saving.context.actor.id === context.actor.id
        ? saving
        : respond(409, { code: 'studio_context_changed' });
    };

    if (operation.kind === 'candidate') {
      if (!body || !('draftVersion' in body)) return respond(400, { code: 'bad_request' });
      const prepared = engine.prepareCandidate({
        conversation: loaded,
        draftVersion: body.draftVersion,
      });
      if (prepared.kind === 'refuse') return respond(409, prepared.refusal);
      const building = await reopen();
      if (building instanceof Response) return building;
      const build = blank ? { ...prepared.build, baseArtifactDigest: null } : prepared.build;
      const answered = await call('POST', `${path}/candidates`, build, building.token);
      const status = answered.status === 201 ? 201 : 200;
      const built = await conversationOf(answered, operation.id);
      return built instanceof Response ? built : respond(status, engine.view(built));
    }
    if (!body || !('message' in body)) return respond(400, { code: 'bad_request' });

    const answer = await engine.respond({
      conversation: loaded,
      message: body.message,
      expectedVersion: body.expectedVersion,
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(TURN_TIMEOUT_MS)]),
    });
    if (answer.kind === 'refuse') return respond(409, answer.refusal);
    const saving = await reopen();
    if (saving instanceof Response) return saving;
    const save = blank ? { ...answer.save, baseArtifactDigest: null } : answer.save;
    const saved = await conversationOf(
      await call('POST', `${path}/turns`, save, saving.token),
      operation.id,
    );
    return saved instanceof Response ? saved : respond(201, engine.view(saved));
  } catch {
    return unavailable();
  }
}
