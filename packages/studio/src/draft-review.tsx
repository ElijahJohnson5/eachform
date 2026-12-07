'use client';

// A saved draft, read only, for someone who may publish but not draft (D8): what it changes and
// its preview (in place in the drawer), its status, and Publish, which checks exactly this draft
// version and asks once more. No conversation, no prompt, no edits: the relay refuses those too.

import { useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { useSavedDraft } from './draft-review-state.ts';
import { ChangesPane, StatusLine } from './editor-panes.tsx';
import { featureName } from './format.ts';
import { PreviewPane } from './preview-pane.tsx';
import { PublishDialog, usePublish } from './publish.tsx';
import { knownFeature, useStudioSession } from './session.tsx';
import { draftStatus } from './status.ts';
import { Busy, Icon, StatusPill } from './ui.tsx';
import { useWidth } from './use-width.ts';

/** From this width the preview and the changes sit side by side. */
const SPLIT_WIDTH = 880;

type Tab = 'preview' | 'changes';
const TABS: readonly { readonly id: Tab; readonly label: string }[] = [
  { id: 'preview', label: 'Preview' },
  { id: 'changes', label: 'Changes' },
];

export function DraftReview({
  feature,
  conversation,
}: {
  readonly feature: string;
  readonly conversation: string;
}): ReactNode {
  const session = useStudioSession();
  const { navigate, words } = session;
  const state = useSavedDraft(conversation);
  const flow = usePublish(state);
  const root = useRef<HTMLDivElement>(null);
  const split = useWidth(root) >= SPLIT_WIDTH;
  const [tab, setTab] = useState<Tab>('preview');
  const uid = useId();
  const { view, phase } = state;
  const live = knownFeature(session, feature);
  const name = featureName(feature, live?.name);
  const draft = view?.draft ?? null;
  const status = draft
    ? draftStatus(
        {
          draftVersion: draft.version,
          builds: view?.candidates ?? [],
          live: view?.conversation.base !== null,
        },
        words,
      )
    : null;
  const build = view?.candidates?.find((candidate) => candidate.draftVersion === draft?.version);
  const publishable =
    flow.step !== null && ['build', 'building', 'review'].includes(flow.step.kind);
  // Closed: what the organization runs moved on since the draft was saved.
  const closed = view !== null && !view.conversation.current;

  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
    event.preventDefault();
    const next = tab === 'preview' ? 'changes' : 'preview';
    setTab(next);
    document.getElementById(`${uid}-tab-${next}`)?.focus();
  };

  const panes: Record<Tab, ReactNode> = view
    ? {
        preview: <PreviewPane view={view} name={name} working={null} />,
        changes: <ChangesPane view={view} />,
      }
    : { preview: null, changes: null };

  return (
    <div
      ref={root}
      className="ef-editor ef-review"
      data-testid="draft-review"
      data-layout={split ? 'split' : 'tabs'}
    >
      <div className="ef-editor__bar">
        <button
          type="button"
          className="ef-icon-button"
          aria-label="All customizations"
          onClick={() => navigate({ name: 'home' })}
        >
          <Icon name="back" />
        </button>
        <div className="ef-editor__title">
          <h2 className="ef-editor__name" data-screen-heading tabIndex={-1}>
            {name}
          </h2>
        </div>
        <div className="ef-editor__status" aria-live="polite">
          {status ? <StatusPill status={status} state={build?.publication?.state} /> : null}
        </div>
        <div className="ef-editor__actions">
          {live && live.history.length > 0 ? (
            <button
              type="button"
              className="ef-button ef-button--quiet"
              onClick={() => navigate({ name: 'history', feature })}
            >
              <Icon name="clock" />
              History
            </button>
          ) : null}
          {publishable && words.canPublish && !closed ? (
            <button
              type="button"
              className="ef-button ef-button--primary"
              disabled={state.busy}
              onClick={flow.start}
            >
              Publish
            </button>
          ) : null}
        </div>
      </div>
      <p className="ef-review__note" data-testid="draft-review-note">
        {draft
          ? `Draft ${draft.version}, read only. Teammates who can draft change it; you check it and publish it.`
          : 'Read only.'}
      </p>
      {closed ? (
        <p className="ef-notice ef-notice--attention" role="status" data-testid="draft-closed">
          Your team runs another version of {name} now, so this draft can’t be published. A teammate
          who can draft can start again from what runs now.
        </p>
      ) : null}
      {status && draft && !closed ? (
        <StatusLine status={status} flow={flow} state={state} onEdit={null} />
      ) : null}
      {state.problem ? (
        <div className="ef-notice ef-notice--danger" role="alert" data-testid="authoring-problem">
          <p>{state.problem.message}</p>
          {state.problem.code === 'stale_draft' ? (
            <button type="button" className="ef-button" onClick={state.reload}>
              Load the latest draft
            </button>
          ) : null}
        </div>
      ) : null}

      {phase.kind === 'starting' ? (
        <div className="ef-state">
          <Busy label="Opening the draft…" />
        </div>
      ) : phase.kind === 'failed' ? (
        <div className="ef-state">
          <p className="ef-notice ef-notice--danger" role="alert" data-testid="authoring-problem">
            {phase.problem.message}
          </p>
          <button type="button" className="ef-button" onClick={() => navigate({ name: 'home' })}>
            Back to all customizations
          </button>
        </div>
      ) : split ? (
        <div className="ef-review__split">
          {panes.preview}
          {panes.changes}
        </div>
      ) : (
        <div className="ef-editor__tabs">
          <div className="ef-tabs" role="tablist" aria-label="Draft">
            {TABS.map((candidate) => (
              <button
                key={candidate.id}
                id={`${uid}-tab-${candidate.id}`}
                type="button"
                role="tab"
                className="ef-tab"
                aria-selected={tab === candidate.id}
                aria-controls={`${uid}-panel-${candidate.id}`}
                tabIndex={tab === candidate.id ? 0 : -1}
                onClick={() => setTab(candidate.id)}
                onKeyDown={onTabKey}
              >
                {candidate.label}
              </button>
            ))}
          </div>
          {TABS.map((candidate) => (
            <div
              key={candidate.id}
              id={`${uid}-panel-${candidate.id}`}
              role="tabpanel"
              aria-labelledby={`${uid}-tab-${candidate.id}`}
              className="ef-tabpanel"
              hidden={tab !== candidate.id}
            >
              {panes[candidate.id]}
            </div>
          ))}
        </div>
      )}
      {flow.dialog ? <PublishDialog flow={flow} state={state} /> : null}
    </div>
  );
}
