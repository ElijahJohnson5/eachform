/**
 * Control-plane calls of a Studio turn (E3-b): each on a fresh single-use session for the same
 * tenant and actor, loading the conversation, and saving a turn with its id. A save that lost
 * compare-and-set (`stale_draft`: the draft moved meanwhile, in another window or by another
 * edit) is re-applied once onto the newer draft by the engine, or refused in words the
 * administrator can act on. Refusals keep the control plane's code and message.
 */
import type { TrustedContext } from './context.ts';
import { isJsonObject, type JsonObject } from './json-data.ts';
import { readLimited } from './streams.ts';
import { MAX_CONVERSATION_BYTES, readConversation } from './studio-authoring.ts';
import type { AuthoringConversation, AuthoringSave, StudioAuthoring } from './studio-authoring.ts';
import { readRefusal } from './studio-publishing.ts';

/** Each control-plane call of a turn. */
export const CONTROL_PLANE_TIMEOUT_MS = 5_000;

/** A refused or failed call: the status and body the browser gets. */
export interface Failure {
  readonly failed: true;
  readonly status: number;
  readonly body: JsonObject;
}

export interface TurnRelay {
  readonly engine: StudioAuthoring;
  readonly context: TrustedContext;
  /**
   * A fresh single-use session token for the same tenant and actor. `detached`: not tied to the
   * browser request (a model turn outlives a dropped connection).
   */
  readonly session: (detached: boolean) => Promise<string | Failure>;
  readonly send: (
    method: 'GET' | 'POST',
    path: string,
    token: string,
    signal: AbortSignal,
    payload?: unknown,
  ) => Promise<Response>;
}

export const failure = (status: number, body: JsonObject): Failure => ({
  failed: true,
  status,
  body,
});
export const unavailable = (): Failure => failure(503, { code: 'studio_unavailable' });
export const isFailure = (value: unknown): value is Failure =>
  isJsonObject(value) && value['failed'] === true;

export async function readObject(response: Response): Promise<JsonObject | undefined> {
  const bytes = await readLimited(response.body, MAX_CONVERSATION_BYTES);
  if (!bytes) return undefined;
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  return isJsonObject(value) ? value : undefined;
}

/** A control-plane answer that is not 2xx: its refusal, a uniform 404, or unavailable. */
export async function failureOf(response: Response): Promise<Failure> {
  if (response.status === 409) {
    const refusal = readRefusal(await readObject(response));
    return refusal ? failure(409, { ...refusal }) : unavailable();
  }
  await response.body?.cancel();
  return response.status === 404 ? failure(404, { code: 'not_found' }) : unavailable();
}

/** A control-plane call on a fresh session: the answer's JSON object, or why not. */
export async function controlPlane(
  relay: TurnRelay,
  method: 'GET' | 'POST',
  path: string,
  options: {
    readonly detached: boolean;
    readonly signal?: AbortSignal;
    readonly payload?: unknown;
  },
): Promise<JsonObject | Failure> {
  const token = await relay.session(options.detached);
  if (isFailure(token)) return token;
  const timeout = AbortSignal.timeout(CONTROL_PLANE_TIMEOUT_MS);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await relay.send(method, path, token, signal, options.payload);
  if (!response.ok) return failureOf(response);
  return (await readObject(response)) ?? unavailable();
}

/** The tenant's conversation `id`, checked. */
export async function loadConversation(
  relay: TurnRelay,
  id: string,
  detached: boolean,
  signal?: AbortSignal,
): Promise<AuthoringConversation | Failure> {
  const answer = await controlPlane(relay, 'GET', `conversations/${id}`, {
    detached,
    ...(signal ? { signal } : {}),
  });
  if (isFailure(answer)) return answer;
  return readConversation(answer, relay.context, id) ?? unavailable();
}

export interface Saved {
  readonly conversation: AuthoringConversation;
  readonly save: AuthoringSave;
}

async function post(
  relay: TurnRelay,
  conversation: AuthoringConversation,
  save: AuthoringSave,
  turnId: string,
  detached: boolean,
): Promise<AuthoringConversation | Failure> {
  // A new feature's saves name no base: the control plane checks it still has none.
  const body = {
    ...save,
    ...(conversation.start === 'blank' ? { baseArtifactDigest: null } : {}),
    turnId,
  };
  const answer = await controlPlane(relay, 'POST', `conversations/${conversation.id}/turns`, {
    detached,
    payload: body,
  });
  if (isFailure(answer)) return answer;
  return readConversation(answer, relay.context, conversation.id) ?? unavailable();
}

/**
 * Saves `save` as turn `turnId` (idempotent: a turn saved already answers with the conversation),
 * rebasing it once when the draft moved meanwhile.
 */
export async function saveTurn(
  relay: TurnRelay,
  conversation: AuthoringConversation,
  save: AuthoringSave,
  turnId: string,
  detached: boolean,
): Promise<Saved | Failure> {
  const first = await post(relay, conversation, save, turnId, detached);
  if (!isFailure(first)) return { conversation: first, save };
  const { engine } = relay;
  if (first.body['code'] !== 'stale_draft' || !engine.rebase) return first;
  const fresh = await loadConversation(relay, conversation.id, detached);
  if (isFailure(fresh)) return fresh;
  const rebased = engine.rebase({ conversation: fresh, save });
  if (rebased.kind === 'refuse') return failure(409, { ...rebased.refusal });
  const second = await post(relay, fresh, rebased.save, turnId, detached);
  return isFailure(second) ? second : { conversation: second, save: rebased.save };
}
