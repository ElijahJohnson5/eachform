'use client';

// The conversation: what the admin asked, what Studio asked back (with the answers it offers as
// buttons), what each draft did, and the box to ask for the next change. Turn text is model
// output: it renders as plain text only.

import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { useStudioSession } from './session.tsx';
import type { AuthoringTurn, AuthoringView } from './types.ts';
import { Busy, Icon } from './ui.tsx';

const MAX_MESSAGE = 2000;
/** Show the remaining-turns notice from this many turns left. */
const FEW_TURNS = 3;

const KIND_TEXT: Readonly<Record<string, string>> = {
  clarification: 'Studio asks',
  draft: 'Studio drafted',
  unsupported: 'Studio can’t do this',
  invalid: 'Studio couldn’t use its answer',
};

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
  /** A message on its way (shown until Studio answers). */
  readonly pending: string | null;
  readonly busy: boolean;
  readonly onSend: (text: string) => void;
  /** Starts over on the installed revision (a new conversation). */
  readonly onNew: () => void;
  readonly problem: ReactNode;
}

export function Conversation({
  view,
  pending,
  busy,
  onSend,
  onNew,
  problem,
}: ConversationProps): ReactNode {
  const { words } = useStudioSession();
  const inputId = useId();
  const [message, setMessage] = useState('');
  const log = useRef<HTMLOListElement>(null);
  const turns = view?.turns ?? [];
  const count = turns.length + (pending ? 1 : 0);
  useEffect(() => {
    const element = log.current;
    if (element && count > 0) element.scrollTop = element.scrollHeight;
  }, [count, busy]);

  const stale = view !== null && !view.conversation.current;
  const left = view?.conversation.turnsLeft ?? Number.POSITIVE_INFINITY;
  const closed = stale || left <= 0;
  const send = (text: string) => {
    if (busy || closed || text.trim() === '') return;
    onSend(text);
    setMessage('');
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
        {turns.length === 0 && !pending ? (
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
        {pending ? (
          <li className="ef-turn ef-turn--you ef-turn--pending">
            <p className="ef-turn__who">You</p>
            <p className="ef-turn__text" dir="auto">
              {answerText(pending, turns.at(-1))}
            </p>
          </li>
        ) : null}
      </ol>

      <div className="ef-conversation__foot">
        {busy ? <Busy label="Studio is working…" /> : null}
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
          <button
            type="submit"
            className="ef-button ef-button--primary ef-composer__send"
            disabled={busy || closed || message.trim() === ''}
          >
            <Icon name="send" />
            Send
          </button>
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
