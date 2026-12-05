'use client';

// The Editor: the conversation beside the preview of its draft, with the draft's changes, under a
// top bar with the feature's name, its status and Publish. Wide: two panes. Narrow (the drawer,
// a phone): tabs for Chat, Preview and Changes.

import { useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { baseText } from './base-text.ts';
import { ChangeList } from './changes.tsx';
import { Conversation } from './conversation.tsx';
import { EditPanel } from './edit-mode.tsx';
import type { Batch } from './edit-ops.ts';
import { useConversation } from './editor-state.ts';
import type { ConversationState } from './editor-state.ts';
import type { Working } from './editor-turns.ts';
import { featureName } from './format.ts';
import { PreviewCanvas } from './preview-canvas.tsx';
import { PublishDialog, usePublish } from './publish.tsx';
import type { PublishFlow } from './publish.tsx';
import { FeatureTitle } from './rename.tsx';
import { knownFeature, useStudioSession } from './session.tsx';
import { draftStatus, featureStatus } from './status.ts';
import type { StudioStatus } from './status.ts';
import { rememberConversation } from './storage.ts';
import type { AuthoringView } from './types.ts';
import { Busy, Icon, StatusDetail, StatusPill, TechnicalDetails } from './ui.tsx';
import { useWidth } from './use-width.ts';

/** From this width the Editor shows the conversation and the preview side by side. */
const SPLIT_WIDTH = 880;

type Tab = 'chat' | 'preview' | 'changes';
const TABS: readonly { readonly id: Tab; readonly label: string }[] = [
  { id: 'chat', label: 'Chat' },
  { id: 'preview', label: 'Preview' },
  { id: 'changes', label: 'Changes' },
];

interface EditControls {
  readonly on: boolean;
  readonly toggle: () => void;
  readonly busy: boolean;
  readonly onEdit: (batch: Batch) => void;
  readonly onUndo: () => void;
}

function PreviewActions({
  view,
  edit,
}: {
  readonly view: AuthoringView;
  readonly edit: EditControls;
}): ReactNode {
  const undo = view.undo;
  if (!view.draft?.outline && !undo) return null;
  return (
    <div className="ef-pane__actions">
      {undo ? (
        <button
          type="button"
          className="ef-button ef-button--quiet"
          data-testid="authoring-undo"
          aria-label={`Undo: ${undo.changes[0] ?? 'the last change'}`}
          disabled={edit.busy}
          onClick={edit.onUndo}
        >
          <Icon name="undo" />
          Undo
        </button>
      ) : null}
      {view.draft?.outline ? (
        <button
          type="button"
          className={`ef-button${edit.on ? ' ef-button--primary' : ''}`}
          data-testid="authoring-edit"
          aria-pressed={edit.on}
          disabled={edit.busy && !edit.on}
          onClick={edit.toggle}
        >
          <Icon name="pencil" />
          {edit.on ? 'Done editing' : 'Edit'}
        </button>
      ) : null}
    </div>
  );
}

function PreviewPane({
  view,
  name,
  working,
  edit,
}: {
  readonly view: AuthoringView;
  readonly name: string;
  readonly working: Working | null;
  readonly edit: EditControls;
}): ReactNode {
  const { draft, installed, conversation } = view;
  const provisional = working?.preview ?? null;
  const preview = provisional ?? draft?.preview ?? installed?.preview;
  if (!preview && conversation.base === null) {
    // A new feature has nothing to show before its first draft (an empty plan isn't a feature).
    return (
      <section className="ef-pane" aria-label="Preview" data-testid="authoring-preview">
        <div className="ef-blank" data-testid="authoring-preview-empty">
          <p className="ef-blank__title">Nothing to preview yet</p>
          <p className="ef-blank__text">
            Describe what {name} should do. Studio shows its first draft here, with sample data.
          </p>
        </div>
      </section>
    );
  }
  if (!preview || (!preview.fixtures && !draft)) {
    return <p className="ef-empty">There’s no sample data to preview {name} with.</p>;
  }
  const added = draft?.changes.find((change) => change.kind === 'page_added')?.subject;
  const changedPage = draft?.changes.find((change) => change.subject)?.subject;
  const initialSlug = preview.pages.find((page) => page.id === (added ?? changedPage))?.slug;
  const outline = draft?.outline;
  return (
    <section
      className={`ef-pane${provisional ? ' ef-pane--provisional' : ''}`}
      aria-label="Preview"
      data-testid="authoring-preview"
    >
      <div className="ef-pane__head">
        <h3 className="ef-pane__title">
          {provisional ? 'Changing the draft' : draft ? `Draft ${draft.version}` : 'Live version'}
        </h3>
        <p className="ef-pane__note">
          {provisional
            ? 'Not saved yet. Studio saves it when it has finished; Stop keeps the draft as it was.'
            : draft
              ? conversation.base === null
                ? 'With sample data. Your team doesn’t see it until you publish.'
                : 'With sample data. Your team still sees the live version.'
              : 'What your team has now, with sample data.'}
        </p>
        {provisional ? null : <PreviewActions view={view} edit={edit} />}
      </div>
      {edit.on && outline && !provisional ? (
        <EditPanel outline={outline} busy={edit.busy} onEdit={edit.onEdit} />
      ) : null}
      {preview.fixtures ? (
        <PreviewCanvas
          key={
            provisional
              ? `working-${working?.turnId}`
              : draft
                ? `draft-${draft.version}`
                : 'installed'
          }
          feature={preview.feature}
          pages={preview.pages}
          fixtures={preview.fixtures}
          initialSlug={initialSlug}
          draft={draft !== null || provisional !== null}
          provisional={provisional !== null}
          caption={
            provisional
              ? 'Not saved yet, sample data'
              : draft
                ? `Draft ${draft.version}, sample data`
                : 'Live version, sample data'
          }
        />
      ) : (
        <p className="ef-empty">There’s no sample data to preview {name} with.</p>
      )}
    </section>
  );
}

function ChangesPane({ view }: { readonly view: AuthoringView }): ReactNode {
  const { draft, conversation, candidates } = view;
  const build = candidates?.find((candidate) => candidate.draftVersion === draft?.version);
  return (
    <section className="ef-pane" aria-label="Changes">
      <div className="ef-pane__head">
        <h3 className="ef-pane__title">
          {draft ? `Changes in draft ${draft.version}` : 'Changes'}
        </h3>
      </div>
      {draft ? (
        <ChangeList
          review={draft.review}
          changes={draft.changes}
          warnings={draft.warnings}
          testId="authoring-changes"
        />
      ) : (
        <p className="ef-empty">No changes yet. Ask for one in the conversation.</p>
      )}
      <TechnicalDetails
        rows={[
          { label: 'Conversation', value: conversation.id },
          { label: 'Conversation version', value: conversation.version },
          { label: 'Base version', value: conversation.base?.version ?? 'none (a new feature)' },
          { label: 'Base artifact', value: conversation.base?.artifactDigest },
          { label: 'Draft plan', value: draft?.planDigest },
          { label: 'Build', value: build?.id },
          { label: 'Build state', value: build?.state },
          { label: 'Built artifact', value: build?.artifactDigest },
          { label: 'Offer', value: build?.offer },
          { label: 'Publication request', value: build?.publication?.id },
          { label: 'Binding', value: build?.publication?.bindingDigest },
          { label: 'Generation', value: build?.publication?.observedGeneration },
        ]}
      />
    </section>
  );
}

function StatusLine({
  status,
  flow,
  state,
  onEdit,
}: {
  readonly status: StudioStatus;
  readonly flow: PublishFlow;
  readonly state: ConversationState;
  readonly onEdit: () => void;
}): ReactNode {
  const action =
    status.action === 'check-again'
      ? { label: 'Check again', run: flow.start }
      : status.action === 'publish-again'
        ? { label: 'Publish again', run: flow.start }
        : status.action === 'refresh'
          ? { label: 'Check status', run: state.reload }
          : status.action === 'edit'
            ? { label: 'Change the draft', run: onEdit }
            : null;
  const loud = status.tone === 'danger' || status.tone === 'attention';
  return (
    <div className={`ef-statusline ef-statusline--${status.tone}`} data-testid="draft-status">
      <div className="ef-statusline__text">
        <p className="ef-statusline__sentence">{status.sentence}</p>
        <StatusDetail detail={status.detail} />
        {status.alternative ? <p className="ef-statusline__detail">{status.alternative}</p> : null}
      </div>
      {action && loud ? (
        <button type="button" className="ef-button" onClick={action.run}>
          {action.label}
        </button>
      ) : null}
    </div>
  );
}

export function Editor({
  feature: requested,
  conversation,
  prompt,
  called = null,
}: {
  /** The feature, or `null` to start a new feature of the organization's own. */
  readonly feature: string | null;
  readonly conversation: string | null;
  readonly prompt: string | null;
  readonly called?: string | null;
}): ReactNode {
  const session = useStudioSession();
  const { navigate, words, client } = session;
  const state = useConversation(requested, conversation, prompt, called);
  const flow = usePublish(state);
  const root = useRef<HTMLDivElement>(null);
  const width = useWidth(root);
  const split = width >= SPLIT_WIDTH;
  const [tab, setTab] = useState<Tab>('chat');
  const [editing, setEditing] = useState(false);
  const uid = useId();
  const { view, phase } = state;
  const editControls: EditControls = {
    on: editing,
    toggle: () => setEditing(!editing),
    busy: state.busy,
    onEdit: (batch) => void state.turns.edit(batch),
    onUndo: () => void state.turns.undo(),
  };
  // A new feature's id comes with the conversation's first view.
  const feature = view?.conversation.feature ?? requested;
  const live = knownFeature(session, feature);
  const own = live?.owner === 'tenant' || view?.conversation.base === null || requested === null;
  const name = feature
    ? featureName(feature, live?.name ?? called)
    : featureName('', called ?? 'New feature');
  const status =
    (view?.draft
      ? draftStatus(
          {
            draftVersion: view.draft.version,
            builds: view.candidates ?? [],
            live: view.conversation.base !== null,
          },
          words,
        )
      : null) ?? (live ? featureStatus(live, words) : null);
  const build = view?.candidates?.find(
    (candidate) => candidate.draftVersion === view.draft?.version,
  );
  // Publish while the draft is unchecked, being checked, checked, or after a failed check; not
  // once it was sent (its status then says what happens next).
  const publishable =
    flow.step !== null && ['build', 'building', 'review'].includes(flow.step.kind);

  const focusComposer = () => {
    setTab('chat');
    requestAnimationFrame(() =>
      root.current?.querySelector<HTMLElement>('.ef-composer__input')?.focus(),
    );
  };
  const startOver = () => {
    if (feature === null) return;
    rememberConversation(client.instance, feature, null);
    navigate({ name: 'editor', feature, conversation: null, prompt: null });
  };
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = TABS.findIndex((candidate) => candidate.id === tab);
    const next =
      event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const target = TABS[(next + TABS.length) % TABS.length];
    if (!target) return;
    setTab(target.id);
    document.getElementById(`${uid}-tab-${target.id}`)?.focus();
  };

  const problem = state.problem ? (
    <div className="ef-notice ef-notice--danger" role="alert" data-testid="authoring-problem">
      <p>{state.problem.message}</p>
      {state.problem.code === 'stale_draft' ? (
        <button type="button" className="ef-button" onClick={state.reload}>
          Reload the conversation
        </button>
      ) : null}
    </div>
  ) : null;

  const chat = (
    <Conversation
      view={view}
      busy={state.busy}
      state={state.turns}
      onNew={startOver}
      problem={problem}
    />
  );
  const panes: Record<Tab, ReactNode> = {
    chat,
    preview: view ? (
      <PreviewPane view={view} name={name} working={state.turns.working} edit={editControls} />
    ) : null,
    changes: view ? <ChangesPane view={view} /> : null,
  };
  const changeCount =
    view?.draft?.changes.filter((change) => change.kind !== 'version').length ?? 0;

  return (
    <div
      ref={root}
      className="ef-editor"
      data-testid="authoring-panel"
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
        <FeatureTitle key={feature ?? 'new'} feature={feature} name={name} own={own} />
        <div className="ef-editor__status" aria-live="polite">
          {status ? <StatusPill status={status} state={build?.publication?.state} /> : null}
        </div>
        <div className="ef-editor__actions">
          {live && feature && live.history.length > 0 ? (
            <button
              type="button"
              className="ef-button ef-button--quiet"
              onClick={() => navigate({ name: 'history', feature })}
            >
              <Icon name="clock" />
              History
            </button>
          ) : null}
          {publishable && words.canPublish ? (
            <button
              type="button"
              className="ef-button ef-button--primary"
              disabled={state.busy}
              title={state.busy ? 'Publish once Studio has saved your change' : undefined}
              onClick={flow.start}
            >
              Publish
            </button>
          ) : null}
          {publishable && !words.canPublish ? (
            <p className="ef-editor__ask">Ask an admin to publish</p>
          ) : null}
        </div>
      </div>
      {view && !view.draft ? (
        <p className="ef-editor__base" data-testid="authoring-base">
          {baseText(view.conversation.base, words.provider)}
        </p>
      ) : null}
      {status && view?.draft ? (
        <StatusLine status={status} flow={flow} state={state} onEdit={focusComposer} />
      ) : null}

      {phase.kind === 'starting' ? (
        <div className="ef-state">
          <Busy
            label={requested === null ? 'Starting your new feature…' : 'Starting a conversation…'}
          />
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
        <div className="ef-editor__split">
          <section className="ef-editor__chat" aria-label="Conversation">
            {chat}
          </section>
          <div className="ef-editor__side">
            {panes.preview}
            {panes.changes}
          </div>
        </div>
      ) : (
        <div className="ef-editor__tabs">
          <div className="ef-tabs" role="tablist" aria-label="Editor">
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
                {candidate.id === 'changes' && changeCount > 0 ? (
                  <span className="ef-tab__count">{changeCount}</span>
                ) : null}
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
