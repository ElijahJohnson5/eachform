'use client';

import type { ReactNode } from 'react';
import { useCallback, useId, useState } from 'react';

import { DraftPublishing } from './studio-authoring-build.tsx';
import { AuthoringDraft } from './studio-authoring-draft.tsx';
import type { AuthoringTurn, AuthoringView } from './studio-authoring-view.ts';
import { featureTitle, readAuthoringView } from './studio-authoring-view.ts';
import { baseText } from './studio-base-text.ts';
import { CONTEXT_CHANGED, StudioRequestError, studioRequest } from './studio-request.ts';
import type { StudioInstance } from './studio-request.ts';

const MAX_MESSAGE = 2000;

const KIND_TEXT: Readonly<Record<string, string>> = {
  clarification: 'Studio asks',
  draft: 'Studio drafted',
  unsupported: 'Studio cannot do this',
  invalid: 'Studio could not use its answer',
};

function Turn({
  turn,
  last,
  busy,
  onChoose,
}: {
  readonly turn: AuthoringTurn;
  readonly last: boolean;
  readonly busy: boolean;
  readonly onChoose: (value: string) => void;
}) {
  const studio = turn.from === 'studio';
  return (
    <li
      data-testid="authoring-turn"
      data-kind={turn.kind}
      className={`rounded-md p-3 text-sm ${studio ? 'bg-slate-50' : 'ml-8 bg-blue-50'}`}
    >
      <p className="text-xs font-medium text-slate-500">
        {studio ? (KIND_TEXT[turn.kind] ?? 'Studio') : 'You'}
      </p>
      <p className="mt-1 whitespace-pre-line">{turn.text}</p>
      {turn.details.length > 0 ? (
        <ul className="mt-2 list-disc pl-5 text-xs text-slate-600">
          {turn.details.map((detail) => (
            <li key={detail}>{detail}</li>
          ))}
        </ul>
      ) : null}
      {turn.options.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-2">
          {turn.options.map((option) =>
            last && turn.kind === 'clarification' ? (
              <button
                key={option.value}
                type="button"
                disabled={busy}
                className="rounded-md border border-blue-800 px-2 py-1 text-xs text-blue-900 disabled:opacity-60"
                onClick={() => onChoose(option.value)}
              >
                {option.label}
              </button>
            ) : (
              <span key={option.value} className="rounded-md border px-2 py-1 text-xs">
                {option.label}
              </span>
            ),
          )}
        </div>
      ) : null}
    </li>
  );
}

/**
 * Conversational drafts (ADR-0023): ask Studio to change an installed feature, answer its
 * questions, and see the checked draft on synthetic data next to the conversation. The live
 * installation never changes here.
 */
export function StudioAuthoring({
  instance,
  features,
  onContextChanged,
  onPublicationChanged,
}: {
  readonly instance: StudioInstance;
  /** The features this server can draft changes to; Studio refuses one that is not installed. */
  readonly features: readonly string[];
  readonly onContextChanged: (error: unknown) => void;
  /** A draft build was requested for publication (the publishing section reloads). */
  readonly onPublicationChanged: () => void;
}): ReactNode {
  const featureField = useId();
  const [feature, setFeature] = useState(features[0] ?? '');
  const [view, setView] = useState<AuthoringView | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<{ code: string; message: string } | null>(null);

  const fail = useCallback(
    (error: unknown) => {
      if (error instanceof StudioRequestError && error.code === CONTEXT_CHANGED) {
        setView(null);
        onContextChanged(error);
        return;
      }
      setProblem({
        code: error instanceof StudioRequestError ? error.code : '',
        message: error instanceof Error ? error.message : 'Studio is unavailable.',
      });
    },
    [onContextChanged],
  );

  // A view answered later than a newer one (a poll racing a turn) does not replace it.
  const show = useCallback((next: AuthoringView) => {
    setView((shown) =>
      shown?.conversation.id === next.conversation.id &&
      shown.conversation.version > next.conversation.version
        ? shown
        : next,
    );
  }, []);
  const run = useCallback(
    async (action: () => Promise<AuthoringView>) => {
      setBusy(true);
      setProblem(null);
      try {
        show(await action());
      } catch (error) {
        fail(error);
      } finally {
        setBusy(false);
      }
    },
    [fail, show],
  );
  /** Follows a build or a request in the background: no busy state, problems only on change. */
  const follow = useCallback(
    async (action: () => Promise<AuthoringView>) => {
      try {
        const next = await action();
        // Only the conversation still on screen (not one the admin started over from).
        setView((shown) =>
          shown?.conversation.id === next.conversation.id &&
          shown.conversation.version <= next.conversation.version
            ? next
            : shown,
        );
      } catch (error) {
        if (error instanceof StudioRequestError && error.code === CONTEXT_CHANGED) fail(error);
      }
    },
    [fail],
  );

  const start = () =>
    run(() =>
      studioRequest(instance, 'authoring/conversations', 'POST', readAuthoringView, {
        body: { feature },
      }),
    );
  const reload = (id: string) =>
    run(() => studioRequest(instance, `authoring/conversations/${id}`, 'GET', readAuthoringView));
  const send = (text: string) => {
    if (!view || text.trim().length === 0) return;
    const { id, version } = view.conversation;
    void run(async () => {
      const next = await studioRequest(
        instance,
        `authoring/conversations/${id}/turns`,
        'POST',
        readAuthoringView,
        { body: { message: text, expectedVersion: version } },
      );
      setMessage('');
      return next;
    });
  };

  return (
    <section
      aria-labelledby="authoring-title"
      data-testid="authoring-panel"
      className="space-y-4 rounded-lg border border-slate-200 bg-white p-5"
    >
      <header>
        <h2 id="authoring-title" className="font-semibold">
          Change a feature with Studio
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          Describe what your organization needs. Studio asks when something is unclear and shows a
          checked draft on synthetic data. Nothing changes for your users.
        </p>
      </header>

      {view === null ? (
        <div className="flex flex-wrap items-end gap-3">
          <div className="text-sm">
            <label htmlFor={featureField} className="block font-medium">
              Feature
            </label>
            <select
              id={featureField}
              className="mt-1 rounded-md border border-slate-300 px-2 py-1"
              value={feature}
              onChange={(event) => setFeature(event.target.value)}
            >
              {features.map((slug) => (
                <option key={slug} value={slug}>
                  {featureTitle(slug)}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            className="rounded-md bg-blue-800 px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
            disabled={busy || feature === ''}
            onClick={() => void start()}
          >
            {busy ? 'Starting…' : 'Start a conversation'}
          </button>
        </div>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
          <div className="space-y-3">
            <p data-testid="authoring-base" className="text-sm text-slate-600">
              {baseText(featureTitle(view.conversation.feature), view.conversation.base)}{' '}
              {view.conversation.turnsLeft} requests left in this conversation.
            </p>
            {view.notice ? (
              <output className="block text-sm text-amber-900">{view.notice}</output>
            ) : null}
            <ol data-testid="authoring-turns" className="space-y-2">
              {view.turns.map((turn, index) => (
                <Turn
                  key={turn.seq}
                  turn={turn}
                  last={index === view.turns.length - 1}
                  busy={busy}
                  onChoose={send}
                />
              ))}
            </ol>
            <form
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                send(message);
              }}
            >
              <label className="block text-sm font-medium" htmlFor="authoring-message">
                Your request
              </label>
              <textarea
                id="authoring-message"
                className="w-full rounded-md border border-slate-300 p-2 text-sm"
                rows={3}
                maxLength={MAX_MESSAGE}
                value={message}
                onChange={(event) => setMessage(event.target.value)}
              />
              <button
                type="submit"
                className="rounded-md bg-blue-800 px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
                disabled={busy || message.trim().length === 0}
              >
                {busy ? 'Studio is working…' : 'Send'}
              </button>
            </form>
            {problem ? (
              <div role="alert" data-testid="authoring-problem" className="text-sm text-red-800">
                <p>{problem.message}</p>
                {problem.code === 'stale_draft' ? (
                  <button
                    type="button"
                    className="mt-1 underline"
                    onClick={() => void reload(view.conversation.id)}
                  >
                    Reload the conversation
                  </button>
                ) : null}
              </div>
            ) : null}
            <button
              type="button"
              className="text-sm text-slate-700 underline"
              onClick={() => {
                setView(null);
                setProblem(null);
              }}
            >
              Start over
            </button>
          </div>
          <div className="space-y-4">
            <AuthoringDraft view={view} />
            <DraftPublishing
              instance={instance}
              view={view}
              busy={busy}
              run={run}
              follow={follow}
              onPublicationChanged={onPublicationChanged}
            />
          </div>
        </div>
      )}
      {view === null && problem ? (
        <p role="alert" data-testid="authoring-problem" className="text-sm text-red-800">
          {problem.message}
        </p>
      ) : null}
    </section>
  );
}
