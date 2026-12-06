'use client';

// The conversation: what the admin asked, what Studio asked back (with the answers it offers as
// buttons), what each draft and each direct edit changed, what Studio is doing right now (not
// saved until it says so), and the box to ask for the next change. Turn text is model output: it
// renders as plain text only.

import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';

import type { TurnOutcome, TurnsState, Working } from './editor-turns.ts';
import { useStudioSession } from './session.tsx';
import type { AuthoringTurn, AuthoringView } from './types.ts';
import { Busy, Icon, TechnicalDetails } from './ui.tsx';

const MAX_MESSAGE = 2000;
/** Show the remaining-turns notice from this many turns left. */
const FEW_TURNS = 3;

const KIND_TEXT: Readonly<Record<string, string>> = {
  clarification: 'Studio asks',
  draft: 'Studio drafted',
  unsupported: 'Studio can’t do this',
  invalid: 'Studio couldn’t make this change',
};

/** A turn's changes, line by line (plain text). */
function Changes({
  lines,
  label,
  provisional = false,
}: {
  readonly lines: readonly string[];
  readonly label: string;
  readonly provisional?: boolean;
}): ReactNode {
  if (lines.length === 0) return null;
  return (
    <ul
      className={`ef-turn__changes${provisional ? ' ef-turn__changes--provisional' : ''}`}
      aria-label={label}
    >
      {lines.map((line, index) => (
        <li key={index} dir="auto">
          {line}
        </li>
      ))}
    </ul>
  );
}

/** What Studio is doing for the request on its way: provisional until it is saved. */
function WorkingTurn({ working }: { readonly working: Working }): ReactNode {
  const lost = working.connection === 'lost';
  return (
    <li
      className="ef-turn ef-turn--studio ef-turn--working"
      data-testid="authoring-working"
      data-connection={working.connection}
      aria-busy="true"
    >
      <p className="ef-turn__who">
        <span className="ef-working__mark" aria-hidden="true" />
        {working.stopping ? 'Stopping…' : 'Studio is working…'}
      </p>
      <p className="ef-turn__status" dir="auto">
        {lost ? 'The connection dropped. Checking whether Studio saved this…' : working.status}
      </p>
      <Changes lines={working.lines} label="Changes so far, not saved yet" provisional />
    </li>
  );
}

function OutcomeNotice({
  outcome,
  onRetry,
  onDismiss,
}: {
  readonly outcome: TurnOutcome;
  readonly onRetry: () => void;
  readonly onDismiss: () => void;
}): ReactNode {
  const tone =
    outcome.kind === 'unsaved' ? 'danger' : outcome.kind === 'stopped' ? 'quiet' : 'attention';
  return (
    <div
      className={`ef-notice ef-notice--${tone} ef-outcome`}
      role={outcome.kind === 'unsaved' ? 'alert' : 'status'}
      data-testid="turn-outcome"
      data-kind={outcome.kind}
    >
      <p>{outcome.message}</p>
      {outcome.kind === 'unsaved' && outcome.text ? (
        // What Retry sends again: the request itself is not in the conversation, since it was
        // never saved.
        <p className="ef-outcome__request">
          You asked: <q>{outcome.text}</q>
        </p>
      ) : null}
      <div className="ef-outcome__actions">
        {outcome.kind === 'unsaved' && outcome.text ? (
          <button type="button" className="ef-button" onClick={onRetry}>
            Retry
          </button>
        ) : null}
        <button type="button" className="ef-link-button" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}

/** An answer picked from Studio's options reads as the option's label, not its value. */
function answerText(text: string, question: AuthoringTurn | undefined): string {
  return question?.options.find((option) => option.value === text)?.label ?? text;
}

function Turn({
  turn,
  previous,
  next,
  answerable,
  busy,
  onChoose,
}: {
  readonly turn: AuthoringTurn;
  /** The turns around this one: an answer reads as its option's label, a question marks it. */
  readonly previous: AuthoringTurn | undefined;
  readonly next: AuthoringTurn | undefined;
  readonly answerable: boolean;
  readonly busy: boolean;
  readonly onChoose: (value: string) => void;
}): ReactNode {
  const studio = turn.from === 'studio';
  const text = studio ? turn.text : answerText(turn.text, previous);
  const chosen = next && next.from !== 'studio' ? next.text : null;
  if (turn.kind === 'edit') {
    // A direct edit or an undo, in the administrator's own words.
    return (
      <li data-testid="authoring-turn" data-kind="edit" className="ef-turn ef-turn--edit">
        <Icon name="pencil" />
        <div className="ef-turn__edit">
          <p className="ef-turn__text" dir="auto">
            {text}
          </p>
          {(turn.changes?.length ?? 0) > 1 ? (
            <Changes lines={turn.changes ?? []} label="What changed" />
          ) : null}
        </div>
      </li>
    );
  }
  return (
    <li
      data-testid="authoring-turn"
      data-kind={turn.kind}
      className={`ef-turn ef-turn--${studio ? 'studio' : 'you'} ef-turn--${turn.kind}`}
    >
      <p className="ef-turn__who">{studio ? (KIND_TEXT[turn.kind] ?? 'Studio') : 'You'}</p>
      <p className="ef-turn__text" dir="auto">
        {text}
      </p>
      {turn.details.length > 0 ? (
        <ul className="ef-turn__details">
          {turn.details.map((detail) => (
            <li key={detail} dir="auto">
              {detail}
            </li>
          ))}
        </ul>
      ) : null}
      {studio ? <Changes lines={turn.changes ?? []} label="What changed" /> : null}
      {turn.technical && turn.technical.length > 0 ? (
        // The checker's own words, for provider staff (the host's `showTechnicalDetails`).
        <TechnicalDetails
          rows={turn.technical.map((line, index) => ({
            label: index === 0 ? 'Explanation' : `Check ${index}`,
            value: line,
          }))}
        />
      ) : null}
      {turn.options.length > 0 ? (
        <div
          className="ef-turn__options"
          role={answerable ? 'group' : undefined}
          aria-label={answerable ? 'Answers' : undefined}
        >
          {turn.options.map((option) =>
            answerable ? (
              <button
                key={option.value}
                type="button"
                className="ef-choice"
                aria-disabled={busy || undefined}
                onClick={() => {
                  if (!busy) onChoose(option.value);
                }}
              >
                {option.label}
              </button>
            ) : (
              <span
                key={option.value}
                className={`ef-choice ef-choice--past${option.value === chosen ? ' ef-choice--chosen' : ''}`}
              >
                {option.label}
              </span>
            ),
          )}
        </div>
      ) : null}
    </li>
  );
}

export interface ConversationProps {
  readonly view: AuthoringView | null;
  /** Something is under way (a request, an edit): nothing new is sent. */
  readonly busy: boolean;
  readonly state: TurnsState;
  /** Starts over on the installed revision (a new conversation). */
  readonly onNew: () => void;
  readonly problem: ReactNode;
}

export function Conversation({ view, busy, state, onNew, problem }: ConversationProps): ReactNode {
  const { words } = useStudioSession();
  const inputId = useId();
  const { working, outcome, composer: message, setComposer: setMessage } = state;
  const log = useRef<HTMLOListElement>(null);
  const turns = view?.turns ?? [];
  const count = turns.length + (working ? 1 + working.lines.length : 0);
  useEffect(() => {
    const element = log.current;
    if (element && count > 0) element.scrollTop = element.scrollHeight;
  }, [count, busy]);

  const stale = view !== null && !view.conversation.current;
  const left = view?.conversation.turnsLeft ?? Number.POSITIVE_INFINITY;
  const closed = stale || left <= 0;
  const send = (text: string) => {
    if (busy || closed || text.trim() === '') return;
    state.send(text);
  };

  return (
    <div className="ef-conversation">
      <ol
        ref={log}
        className="ef-conversation__log"
        data-testid="authoring-turns"
        aria-label="Conversation"
        role="log"
        aria-live="polite"
      >
        {turns.length === 0 && !working ? (
          <li className="ef-turn ef-turn--hint">
            <p className="ef-turn__text">
              Describe what your organization needs. Studio asks when something is unclear, then
              drafts the change and shows it with sample data.
            </p>
          </li>
        ) : null}
        {turns.map((turn, index) => (
          <Turn
            key={turn.seq}
            turn={turn}
            previous={turns[index - 1]}
            next={turns[index + 1]}
            answerable={index === turns.length - 1 && turn.kind === 'clarification' && !closed}
            busy={busy}
            onChoose={send}
          />
        ))}
        {working ? (
          <li className="ef-turn ef-turn--you ef-turn--pending">
            <p className="ef-turn__who">You</p>
            <p className="ef-turn__text" dir="auto">
              {answerText(working.text, turns.at(-1))}
            </p>
          </li>
        ) : null}
        {working ? <WorkingTurn working={working} /> : null}
      </ol>

      <div className="ef-conversation__foot">
        {state.editing ? <Busy label="Saving your change…" /> : null}
        {outcome ? (
          <OutcomeNotice outcome={outcome} onRetry={state.retry} onDismiss={state.dismiss} />
        ) : null}
        {view?.notice ? (
          <div className="ef-notice ef-notice--attention" role="status">
            <p>{view.notice}</p>
            {stale ? (
              <button type="button" className="ef-button" onClick={onNew}>
                Start a new conversation
              </button>
            ) : null}
          </div>
        ) : null}
        {!stale && left <= FEW_TURNS ? (
          <p className="ef-notice ef-notice--attention" role="status" data-testid="turns-notice">
            {left <= 0
              ? 'This conversation has reached its limit.'
              : `You can ask for ${left} more ${left === 1 ? 'change' : 'changes'} in this conversation.`}{' '}
            {words.canPublish
              ? 'Publish this draft to keep refining it in a new conversation.'
              : 'Ask an admin to publish this draft, then keep refining it in a new conversation.'}
          </p>
        ) : null}
        {problem}
        <form
          className="ef-composer"
          onSubmit={(event) => {
            event.preventDefault();
            send(message);
          }}
        >
          <label htmlFor={inputId} className="ef-visually-hidden">
            Describe a change
          </label>
          <textarea
            id={inputId}
            className="ef-composer__input"
            rows={2}
            maxLength={MAX_MESSAGE}
            placeholder={closed ? 'This conversation is closed.' : 'Describe a change…'}
            disabled={closed}
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                send(message);
              }
            }}
          />
          {working ? (
            <button
              type="button"
              className="ef-button ef-composer__send ef-composer__stop"
              data-testid="authoring-stop"
              disabled={working.stopping}
              onClick={state.stop}
            >
              <Icon name="stop" />
              Stop
            </button>
          ) : (
            <button
              type="submit"
              className="ef-button ef-button--primary ef-composer__send"
              disabled={busy || closed || message.trim() === ''}
            >
              <Icon name="send" />
              Send
            </button>
          )}
        </form>
        {stale ? null : (
          <button type="button" className="ef-link-button" onClick={onNew}>
            Start a new conversation
          </button>
        )}
      </div>
    </div>
  );
}
