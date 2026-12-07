/**
 * The engine process's API (v1), what a host SDK's Studio relay calls when the host is not
 * TypeScript (ADR-0044). Each operation is one method of the server SDK's `StudioAuthoring`, with
 * the method's input as the JSON body, so the engine does exactly what it does inside a TS host
 * and sees exactly what it sees there: the checked conversation (turns, plans, offered plans and
 * synthetic fixtures), the administrator's message and the plan operations of a direct edit.
 * Never records, sessions, tokens or live preview data: the relay keeps those.
 *
 * | Route                        | Body                                                 | Answer                          |
 * | ---------------------------- | ---------------------------------------------------- | ------------------------------- |
 * | `GET /v1/health`             | (unsigned)                                           | `{ status: "ok" }`              |
 * | `GET /v1/describe`           |                                                      | `{ protocol, pins, places }`    |
 * | `POST /v1/view`              | `{ conversation }`                                   | `{ view }`                      |
 * | `POST /v1/edit`              | `{ conversation, expectedVersion, edit }`            | `{ response }`                  |
 * | `POST /v1/rebase`            | `{ conversation, save }`                             | `{ response }`                  |
 * | `POST /v1/candidate`         | `{ conversation, draftVersion }`                     | `{ response }`                  |
 * | `POST /v1/turns`             | `{ turnId, conversation, message, expectedVersion, place? }` | `{ turnId, state }`     |
 * | `POST /v1/turns/{id}/events` | `{ after, waitMs }` (long poll, at most 25 s)        | `{ events, done, result }`      |
 * | `POST /v1/turns/{id}/stop`   | `{}`                                                 | `{ turnId, stopped }`           |
 *
 * Errors are `{ error: code }`: `bad_request` (400), `not_found` (404), `method_not_allowed`
 * (405), `busy` (503), `internal` (500).
 */

import type {
  AuthoringConversation,
  AuthoringEdit,
  AuthoringSave,
  StudioAuthoring,
} from '@eachform/server/studio';

import type { TurnRegistry } from './turns.ts';
import { stateJson } from './turns.ts';

/** The engine API version (`describe.protocol`). */
export const ENGINE_PROTOCOL = 1;
const MAX_WAIT_MS = 25_000;
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const PLACE = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u;
const MAX_MESSAGE = 2000;

export interface Answer {
  readonly status: number;
  readonly body: unknown;
}

export interface RouteDeps {
  readonly engine: StudioAuthoring;
  readonly turns: TurnRegistry;
}

const ok = (body: unknown): Answer => ({ status: 200, body });
const error = (status: number, code: string): Answer => ({ status, body: { error: code } });
const BAD = error(400, 'bad_request');

type Body = Readonly<Record<string, unknown>>;

const isObject = (value: unknown): value is Body =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Exactly these members (and the optional ones), no others. */
function shaped(body: Body, required: readonly string[], optional: readonly string[] = []) {
  const keys = Object.keys(body);
  return (
    required.every((key) => Object.hasOwn(body, key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  );
}

/**
 * The relay's checked conversation. The relay validated it against the control plane's answer
 * and the host's tenant; here it only has to be the shape the engine reads.
 */
function conversationOf(value: unknown): AuthoringConversation | undefined {
  if (
    !isObject(value) ||
    typeof value['id'] !== 'string' ||
    typeof value['feature'] !== 'string' ||
    !count(value['version']) ||
    !Array.isArray(value['turns']) ||
    !isObject(value['base']) ||
    !isObject(value['pins'])
  ) {
    return undefined;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the relay checked it member by member
  return value as unknown as AuthoringConversation;
}

/** One verified request: `segments` below `/v1/`. */
export async function route(
  deps: RouteDeps,
  method: string,
  segments: readonly string[],
  body: unknown,
): Promise<Answer> {
  const { engine, turns } = deps;
  const [first, turnId, action, ...rest] = segments;
  if (method === 'GET' && segments.length === 1 && first === 'describe') {
    return ok({ protocol: ENGINE_PROTOCOL, pins: engine.pins, places: engine.places ?? [] });
  }
  const known =
    (segments.length === 1 &&
      ['view', 'edit', 'rebase', 'candidate', 'turns'].includes(first ?? '')) ||
    (first === 'turns' && rest.length === 0 && (action === 'events' || action === 'stop'));
  if (!known) return error(404, 'not_found');
  if (method !== 'POST') return error(405, 'method_not_allowed');
  if (!isObject(body)) return BAD;

  if (first === 'turns' && turnId !== undefined) {
    if (!UUID.test(turnId)) return error(404, 'not_found');
    if (action === 'stop') {
      return shaped(body, []) ? ok({ turnId, stopped: turns.stop(turnId) }) : BAD;
    }
    const { after, waitMs } = body;
    if (!shaped(body, ['after', 'waitMs']) || !count(after) || !count(waitMs)) return BAD;
    const state = await turns.poll(turnId, after, Math.min(waitMs, MAX_WAIT_MS));
    return state ? ok(stateJson(state)) : error(404, 'not_found');
  }

  const conversation = conversationOf(body['conversation']);
  if (!conversation) return BAD;
  switch (first) {
    case 'view':
      return shaped(body, ['conversation']) ? ok({ view: engine.view(conversation) }) : BAD;
    case 'edit': {
      const { expectedVersion, edit } = body;
      if (!engine.edit) return error(404, 'not_found');
      if (!shaped(body, ['conversation', 'expectedVersion', 'edit']) || !count(expectedVersion)) {
        return BAD;
      }
      if (!isObject(edit) || !(Object.hasOwn(edit, 'ops') || isObject(edit['undo']))) return BAD;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the engine parses and checks the operations
      const typed = edit as unknown as AuthoringEdit;
      return ok({ response: engine.edit({ conversation, expectedVersion, edit: typed }) });
    }
    case 'rebase': {
      if (!engine.rebase) return error(404, 'not_found');
      if (!shaped(body, ['conversation', 'save']) || !isObject(body['save'])) return BAD;
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- this engine's own earlier answer, relayed back
      const save = body['save'] as unknown as AuthoringSave;
      return ok({ response: engine.rebase({ conversation, save }) });
    }
    case 'candidate': {
      const { draftVersion } = body;
      if (!shaped(body, ['conversation', 'draftVersion']) || !count(draftVersion)) return BAD;
      return ok({ response: engine.prepareCandidate({ conversation, draftVersion }) });
    }
    default: {
      const { message, expectedVersion, place } = body;
      const id = body['turnId'];
      if (
        !shaped(body, ['turnId', 'conversation', 'message', 'expectedVersion'], ['place']) ||
        typeof id !== 'string' ||
        !UUID.test(id) ||
        typeof message !== 'string' ||
        message.trim().length === 0 ||
        message.length > MAX_MESSAGE ||
        !count(expectedVersion) ||
        !(place === undefined || (typeof place === 'string' && PLACE.test(place)))
      ) {
        return BAD;
      }
      const started = turns.start({
        turnId: id,
        conversation,
        message,
        expectedVersion,
        ...(typeof place === 'string' ? { place } : {}),
      });
      return started === 'busy' ? error(503, 'busy') : ok({ turnId: id, state: started });
    }
  }
}
