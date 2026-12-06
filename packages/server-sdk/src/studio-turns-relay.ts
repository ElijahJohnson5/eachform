/**
 * Studio turns with browser-made ids (E3-b, ADR-0029).
 *
 * A model turn is registered with the control plane as running under a two-minute lease, which
 * this host renews while the turn runs. It runs independently of the browser request: its events
 * (`status`, `ops` with the provisional changes and preview, then one of `saved`, `question`,
 * `unsupported` or `error`) stream as Server-Sent Events, and a browser whose connection dropped
 * reattaches to them here or asks the control plane where the turn is (a host that died leaves a
 * lease that runs out, which reads as failed). Stop ends the turn on the control plane first, so a
 * save already on its way is refused and nothing provisional is ever saved.
 *
 * A direct edit or an undo is a turn of its own: applied by the engine to the latest saved draft
 * without a model call, and saved with its id.
 */
import type { JsonObject } from './json-data.ts';
import type { AuthoringEdit, AuthoringStreamEvent } from './studio-authoring.ts';
import type { AuthoringConversation } from './studio-authoring.ts';
import { readTurnStatus, type EditBody } from './studio-turn-input.ts';
import {
  controlPlane,
  isFailure,
  loadConversation,
  saveTurn,
  type Failure,
  type TurnRelay,
} from './studio-turn-save.ts';
import type { TurnEventName, TurnOwner, TurnStream, TurnStreams } from './studio-turn-stream.ts';

/** How long one model turn may take, model attempts included. */
const TURN_TIMEOUT_MS = 180_000;
/** Leases last two minutes on the control plane; renewed well before. */
const RENEW_LEASE_MS = 30_000;

const STOPPED = 'Stopped. Studio didn’t change your draft.';
const UNFINISHED = 'Studio couldn’t finish that change, so nothing was saved. Try again.';

export interface ModelTurn {
  readonly conversation: AuthoringConversation;
  readonly message: string;
  readonly expectedVersion: number;
  readonly turnId: string;
  /** The host slot the admin is adding to ("Add something here"), one of the engine's places. */
  readonly place?: string;
  /** Whether the browser asked for the events (`Accept: text/event-stream`). */
  readonly streamed: boolean;
  /** The last event the browser has (`Last-Event-ID`), when it re-sends the same turn. */
  readonly after: number;
}

type Respond = (status: number, body: unknown) => Response;

const ownerOf = (relay: TurnRelay, conversation: string): TurnOwner => ({
  tenant: relay.context.tenantId,
  actor: relay.context.actor.id,
  conversation,
});

const fail = (respond: Respond, outcome: Failure): Response =>
  respond(outcome.status, outcome.body);

/** Which outcome event a saved reply is. */
function outcomeOf(kind: string): TurnEventName {
  if (kind === 'clarification') return 'question';
  if (kind === 'unsupported') return 'unsupported';
  return 'saved';
}

/** The final event of a turn, as the JSON answer of a turn that was not streamed. */
function answerOf(respond: Respond, stream: TurnStream): Response {
  const outcome = stream.outcome();
  if (!outcome) return respond(503, { code: 'studio_unavailable' });
  if (outcome.name !== 'error') return respond(201, outcome.data['view']);
  const { code, message } = outcome.data;
  return code === 'studio_unavailable'
    ? respond(503, { code })
    : respond(409, { code, ...(message === undefined ? {} : { message }) });
}

function lease(relay: TurnRelay, path: string, turnId: string) {
  return controlPlane(relay, 'POST', `${path}/turns/${turnId}/lease`, {
    detached: true,
    payload: { kind: 'model' },
  });
}

function cancel(relay: TurnRelay, path: string, turnId: string) {
  return controlPlane(relay, 'POST', `${path}/turns/${turnId}/cancellation`, {
    detached: true,
    payload: {},
  });
}

async function run(relay: TurnRelay, turn: ModelTurn, stream: TurnStream): Promise<void> {
  const { engine } = relay;
  const { conversation, turnId } = turn;
  const path = `conversations/${conversation.id}`;
  const stopped = stream.abort.signal;
  const signal = AbortSignal.any([stopped, AbortSignal.timeout(TURN_TIMEOUT_MS)]);
  const renewLease = async () => {
    try {
      const renewed = await lease(relay, path, turnId);
      // Stopped or expired elsewhere: this turn can no longer be saved.
      if (isFailure(renewed) && renewed.status === 409) stream.abort.abort();
    } catch {
      // A missed renewal is retried; the lease outlasts several.
    }
  };
  const renew = setInterval(() => void renewLease(), RENEW_LEASE_MS);
  const onEvent = (event: AuthoringStreamEvent) => {
    if (event.kind === 'status') stream.emit('status', { turnId, text: event.text });
    else {
      stream.emit('ops', {
        turnId,
        lines: [...event.lines],
        planDigest: event.planDigest,
        preview: event.preview,
      });
    }
  };
  const error = (body: JsonObject) => stream.emit('error', { turnId, ...body });
  try {
    stream.emit('status', { turnId, text: 'Studio is reading your draft…' });
    const answer = await engine.respond({
      conversation,
      message: turn.message,
      expectedVersion: turn.expectedVersion,
      ...(turn.place === undefined ? {} : { place: turn.place }),
      signal,
      onEvent,
    });
    if (stopped.aborted) {
      error({ code: 'stopped', message: STOPPED });
      return;
    }
    if (answer.kind === 'refuse') {
      await cancel(relay, path, turnId).catch(() => undefined);
      error({ ...answer.refusal });
      return;
    }
    stream.emit('status', { turnId, text: 'Saving…' });
    const saved = await saveTurn(relay, conversation, answer.save, turnId, true);
    if (isFailure(saved)) {
      if (stopped.aborted) error({ code: 'stopped', message: STOPPED });
      else {
        error(
          saved.body['code'] === 'studio_unavailable'
            ? { code: 'studio_unavailable', message: UNFINISHED }
            : saved.body,
        );
        await cancel(relay, path, turnId).catch(() => undefined);
      }
      return;
    }
    stream.emit(outcomeOf(saved.save.reply.kind), {
      turnId,
      view: engine.view(saved.conversation),
    });
  } catch {
    if (stopped.aborted) error({ code: 'stopped', message: STOPPED });
    else {
      error({ code: 'studio_unavailable', message: UNFINISHED });
      await cancel(relay, path, turnId).catch(() => undefined);
    }
  } finally {
    clearInterval(renew);
    stream.end();
  }
}

/** A model turn with an id: leased, then run in the background, streamed or answered once. */
export async function modelTurn(
  relay: TurnRelay,
  streams: TurnStreams,
  respond: Respond,
  turn: ModelTurn,
): Promise<Response> {
  const owner = ownerOf(relay, turn.conversation.id);
  // The same turn sent again (the answer was lost): its events, not a second turn.
  const running = streams.find(turn.turnId, owner);
  if (running) {
    if (!turn.streamed) await running.ended;
    return turn.streamed ? streams.response(running, turn.after) : answerOf(respond, running);
  }
  const path = `conversations/${turn.conversation.id}`;
  const leased = await lease(relay, path, turn.turnId);
  if (isFailure(leased)) {
    if (leased.body['code'] !== 'turn_saved') return fail(respond, leased);
    // Saved by a host that no longer has its events: the conversation as it is.
    const loaded = await loadConversation(relay, turn.conversation.id, true);
    return isFailure(loaded) ? fail(respond, loaded) : respond(201, relay.engine.view(loaded));
  }
  const stream = streams.open(turn.turnId, owner);
  if (!stream) {
    await cancel(relay, path, turn.turnId).catch(() => undefined);
    return respond(503, { code: 'studio_busy' });
  }
  void run(relay, turn, stream);
  if (turn.streamed) return streams.response(stream, 0);
  await stream.ended;
  return answerOf(respond, stream);
}

/** `GET …/turns/{turnId}`: where a turn is, and whether this host still streams its events. */
export async function turnStatus(
  relay: TurnRelay,
  streams: TurnStreams,
  respond: Respond,
  id: string,
  turnId: string,
): Promise<Response> {
  const streaming = streams.find(turnId, ownerOf(relay, id));
  const answer = await controlPlane(relay, 'GET', `conversations/${id}/turns/${turnId}`, {
    detached: false,
  });
  if (isFailure(answer)) {
    return answer.status === 404
      ? respond(200, { turnId, status: 'missing', streaming: false })
      : fail(respond, answer);
  }
  const status = readTurnStatus(answer, turnId);
  if (!status) return respond(503, { code: 'studio_unavailable' });
  return respond(200, {
    turnId,
    kind: status.kind,
    status: status.status,
    failure: status.failure,
    version: status.version,
    streaming: streaming !== undefined && !streaming.done(),
  });
}

/** `GET …/turns/{turnId}/events`: reattach (404 when this host does not have the turn). */
export function turnEvents(
  relay: TurnRelay,
  streams: TurnStreams,
  respond: Respond,
  id: string,
  turnId: string,
  after: number,
): Response {
  const stream = streams.find(turnId, ownerOf(relay, id));
  return stream ? streams.response(stream, after) : respond(404, { code: 'not_streaming' });
}

/** `POST …/turns/{turnId}/stop`: ended on the control plane first, then here. */
export async function stopTurn(
  relay: TurnRelay,
  streams: TurnStreams,
  respond: Respond,
  id: string,
  turnId: string,
): Promise<Response> {
  const stopped = await controlPlane(
    relay,
    'POST',
    `conversations/${id}/turns/${turnId}/cancellation`,
    {
      detached: false,
      payload: {},
    },
  );
  if (isFailure(stopped)) return fail(respond, stopped);
  streams.find(turnId, ownerOf(relay, id))?.abort.abort();
  return respond(200, { turnId, status: 'failed', failure: 'stopped' });
}

/** `POST …/ops`: a direct edit or an undo, saved as turn `turnId`. */
export async function editTurn(
  relay: TurnRelay,
  respond: Respond,
  conversation: AuthoringConversation,
  body: EditBody,
): Promise<Response> {
  const { engine } = relay;
  if (!engine.edit) return respond(404, { code: 'not_found' });
  let edit: AuthoringEdit;
  if ('undo' in body) {
    const answer = await controlPlane(
      relay,
      'GET',
      `conversations/${conversation.id}/turns/${body.undo.turnId}`,
      { detached: false },
    );
    const undone = isFailure(answer) ? undefined : readTurnStatus(answer, body.undo.turnId);
    if (isFailure(answer) && answer.status !== 404) return fail(respond, answer);
    if (!undone || undone.status !== 'saved' || !undone.inverse) {
      return respond(409, {
        code: 'undo_unavailable',
        message: 'That change can’t be undone any more.',
      });
    }
    edit = { undo: { turnId: body.undo.turnId, inverse: undone.inverse, changes: undone.changes } };
  } else {
    edit = { ops: body.ops };
  }
  const answer = engine.edit({ conversation, expectedVersion: body.expectedVersion, edit });
  if (answer.kind === 'refuse') return respond(409, answer.refusal);
  const saved = await saveTurn(relay, conversation, answer.save, body.turnId, false);
  return isFailure(saved) ? fail(respond, saved) : respond(201, engine.view(saved.conversation));
}
