'use client';

// The Editor: the conversation beside the preview of its draft, with the draft's changes, under a
// top bar with the feature's name, its status and Publish. Wide: two panes. Narrow (the drawer,
// a phone): tabs for Chat, Preview and Changes.

import { useEffect, useId, useRef, useState } from 'react';
import type { KeyboardEvent, ReactNode } from 'react';

import { baseText } from './base-text.ts';
import { ChangeList } from './changes.tsx';
import { Conversation } from './conversation.tsx';
import { useConversation } from './editor-state.ts';
import type { ConversationState } from './editor-state.ts';
import { featureName } from './format.ts';
import { MenuEditor } from './menu-editor.tsx';
import { PreviewPane } from './preview-pane.tsx';
import type { EditControls } from './preview-pane.tsx';
import { PublishDialog, usePublish } from './publish.tsx';
import type { PublishFlow } from './publish.tsx';
import { RegionEditor } from './region-editor.tsx';
import { FeatureTitle } from './rename.tsx';
import { knownFeature, useStudioSession } from './session.tsx';
import { draftStatus, featureStatus } from './status.ts';
import type { StudioStatus } from './status.ts';
import { rememberConversation, rememberMenuFeature, rememberedPlace } from './storage.ts';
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
/** Rearranging a region: the region editor is the second tab. */
const REGION_TABS: readonly { readonly id: Tab; readonly label: string }[] = [
  { id: 'chat', label: 'Chat' },
  { id: 'preview', label: 'Layout' },
  { id: 'changes', label: 'Changes' },
];
/** Arranging a menu: the menu editor is the second tab. */
const MENU_TABS: readonly { readonly id: Tab; readonly label: string }[] = [
  { id: 'chat', label: 'Chat' },
  { id: 'preview', label: 'Menu' },
  { id: 'changes', label: 'Changes' },
];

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
  region = null,
  menu = null,
  place = null,
}: {
  /** The feature, or `null` to start a new feature of the organization's own. */
  readonly feature: string | null;
  readonly conversation: string | null;
  readonly prompt: string | null;
  readonly called?: string | null;
  /** A region to rearrange (ADR-0031): the region editor takes the preview's place. */
  readonly region?: string | null;
  /** A host menu to arrange (ADR-0041): the menu editor takes the preview's place. */
  readonly menu?: string | null;
  /** The host slot the conversation drafts for ("Add something here"), if any. */
  readonly place?: string | null;
}): ReactNode {
  const session = useStudioSession();
  const { navigate, words, client } = session;
  // A conversation started on a page keeps drafting for it, where the relay still allows it.
  const asked = place ?? (requested ? rememberedPlace(client.instance, requested) : null);
  const drafting =
    asked !== null && session.bootstrap.authoring?.places.includes(asked) === true ? asked : null;
  const state = useConversation(requested, conversation, prompt, called, drafting);
  const flow = usePublish(state);
  const root = useRef<HTMLDivElement>(null);
  const width = useWidth(root);
  const split = width >= SPLIT_WIDTH;
  // Rearranging a region opens on its layout; the chat is one tab away.
  const [tab, setTab] = useState<Tab>(region === null && menu === null ? 'chat' : 'preview');
  const [editing, setEditing] = useState(false);
  const uid = useId();
  const { view, phase } = state;
  // The last refused edit, shown beside the surface whose save it was (`edit-refusal.tsx`).
  const refused = state.turns.outcome?.kind === 'refused' ? state.turns.outcome : null;
  const editControls: EditControls = {
    on: editing,
    toggle: () => setEditing(!editing),
    busy: state.busy,
    onEdit: (batch) => state.turns.edit(batch),
    onUndo: () => state.turns.undo(),
    refusal: refused,
    onReload: state.reload,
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
    navigate({ name: 'editor', feature, conversation: null, prompt: null, place: drafting });
  };
  const tabs = menu !== null ? MENU_TABS : region === null ? TABS : REGION_TABS;
  // Back to this customization next time the menu is arranged, published or not.
  useEffect(() => {
    if (menu !== null && feature !== null) rememberMenuFeature(client.instance, menu, feature);
  }, [menu, feature, client.instance]);
  const onTabKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    const index = tabs.findIndex((candidate) => candidate.id === tab);
    const next =
      event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const target = tabs[(next + tabs.length) % tabs.length];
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
  const regionOutline =
    region === null ? undefined : view?.regions?.find((candidate) => candidate.name === region);
  const menuOutline =
    menu === null ? undefined : view?.menus?.find((candidate) => candidate.name === menu);
  const panes: Record<Tab, ReactNode> = {
    chat,
    preview:
      view && menu !== null ? (
        menuOutline ? (
          <MenuEditor
            menu={menuOutline}
            view={view}
            busy={state.busy}
            onSave={(batch) => state.turns.edit(batch)}
            refusal={refused}
            onReload={state.reload}
          />
        ) : (
          <p className="ef-empty" data-testid="menu-unavailable">
            {name} can’t arrange this menu.
          </p>
        )
      ) : view && region !== null ? (
        regionOutline ? (
          <RegionEditor
            region={regionOutline}
            view={view}
            busy={state.busy}
            onSave={(batch) => state.turns.edit(batch)}
            refusal={refused}
            onReload={state.reload}
          />
        ) : (
          <p className="ef-empty" data-testid="region-unavailable">
            {name} can’t rearrange this page.
          </p>
        )
      ) : view ? (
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
            {tabs.map((candidate) => (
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
          {tabs.map((candidate) => (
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
