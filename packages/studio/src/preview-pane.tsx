'use client';

// The Editor's preview pane: the draft (or what a running turn is changing, or the live version)
// on the preview canvas, with its edit and undo actions.

import { useDraftShown } from '@eachform/react';
import type { JsonObject } from '@eachform/react';
import type { ReactNode } from 'react';

import { useStudioConfig } from './config.tsx';
import { useDraftInPlace } from './draft-in-place.ts';
import { DRAFT_PREVIEW_PARAM } from './draft-param.ts';
import { draftPageUrl, placedPages, placedPath } from './draft-places.tsx';
import { EditPanel } from './edit-mode.tsx';
import type { Batch } from './edit-ops.ts';
import { EditRefusal, useEditRefusal } from './edit-refusal.tsx';
import type { EditRefusalText } from './edit-refusal.tsx';
import type { Working } from './editor-turns.ts';
import { PreviewCanvas } from './preview-canvas.tsx';
import type { LivePreview } from './preview-canvas.tsx';
import { useStudioSession } from './session.tsx';
import { drawerStore, useDrawerState } from './store.ts';
import type { AuthoringView } from './types.ts';
import { Icon } from './ui.tsx';

export interface EditControls {
  readonly on: boolean;
  readonly toggle: () => void;
  readonly busy: boolean;
  /** Saves a direct edit (resolves `false` when it was not saved). */
  readonly onEdit: (batch: Batch) => Promise<boolean> | void;
  readonly onUndo: () => Promise<boolean> | void;
  /** The conversation's last refused edit (shown here when it was an edit made here). */
  readonly refusal?: EditRefusalText | null;
  /** Loads the latest draft (offered when the draft changed in another window). */
  readonly onReload?: () => void;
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
          onClick={() => void edit.onUndo()}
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

export function PreviewPane({
  view,
  name,
  working,
  edit,
}: {
  readonly view: AuthoringView;
  readonly name: string;
  readonly working: Working | null;
  /** Edit and Undo; absent where the draft is read only (someone who may not draft). */
  readonly edit?: EditControls;
}): ReactNode {
  const { draft, installed, conversation } = view;
  const session = useStudioSession();
  // An edit or undo made here that Studio refused says why here, by the edit controls.
  const own = useEditRefusal(edit?.refusal ?? null, draft?.version ?? null);
  const mine: EditControls | null = edit
    ? {
        ...edit,
        onEdit: (batch) => own.run(() => edit.onEdit(batch)),
        onUndo: () => own.run(() => edit.onUndo()),
      }
    : null;
  const { draftPagePath } = useStudioConfig();
  const drawer = useDrawerState();
  const shownInPlace = useDraftShown();
  const provisional = working?.preview ?? null;
  const preview = provisional ?? draft?.preview ?? installed?.preview;
  // Live data only for a draft (saved, or what a running turn is changing): the relay reads
  // nothing else. The live version and offers keep sample data.
  const source =
    provisional && working
      ? ({ kind: 'working', turnId: working.turnId } as const)
      : draft
        ? ({ kind: 'draft' } as const)
        : null;
  const liveData = session.bootstrap.preview === 'live-read-only' && source !== null;
  const live: LivePreview | null =
    liveData && source
      ? {
          client: session.client,
          conversation: conversation.id,
          source,
          context: entryContext(session.entry.context),
        }
      : null;
  const label = provisional ? 'Not saved yet' : draft ? `Draft ${draft.version}` : 'Live version';
  // Preview in place: the drawer is open on a draft, so the host's pages it has show it.
  useDraftInPlace(
    session.placement === 'drawer' && drawer.open && preview && source
      ? {
          conversation: conversation.id,
          feature: preview.feature,
          pages: preview.pages,
          fixtures: preview.fixtures,
          mode: liveData ? 'live-read-only' : 'synthetic',
          source,
          client: session.client,
          label,
          revision: provisional ? `working-${working?.turnId}` : `draft-${draft?.version}`,
        }
      : null,
  );
  if (!preview && conversation.base === null) {
    // A new feature has nothing to show before its first draft (an empty plan isn't a feature).
    return (
      <section className="ef-pane" aria-label="Preview" data-testid="authoring-preview">
        <div className="ef-blank" data-testid="authoring-preview-empty">
          <p className="ef-blank__title">Nothing to preview yet</p>
          <p className="ef-blank__text">
            Describe what {name} should do. Studio shows its first draft here
            {session.bootstrap.preview === 'live-read-only'
              ? ', with your organization’s data, read only.'
              : ', with sample data.'}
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
  const pageSlug = initialSlug ?? preview.pages[0]?.slug;
  const draftPage =
    draftPagePath !== undefined && pageSlug !== undefined
      ? `${draftPageUrl(draftPagePath, placedPath(placedPages(preview.pages), pageSlug))}?${DRAFT_PREVIEW_PARAM}=${encodeURIComponent(conversation.id)}`
      : null;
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
              ? // Live: the banner over the stage says which data it shows (it changes with the role).
                `${liveData ? '' : 'With sample data. '}${
                  conversation.base === null
                    ? 'Your team doesn’t see it until you publish.'
                    : 'Your team still sees the live version.'
                }`
              : 'What your team has now, with sample data.'}
        </p>
        {provisional || !mine ? null : <PreviewActions view={view} edit={mine} />}
      </div>
      <EditRefusal
        refusal={provisional ? null : own.refusal}
        testId="edit-refused"
        onReload={edit?.onReload}
      />
      {session.placement === 'drawer' && shownInPlace ? (
        <div className="ef-inplace" data-testid="draft-in-place">
          <p className="ef-inplace__text">
            The page behind Studio shows {provisional ? 'this change' : 'the draft'} too, only to
            you.
          </p>
          <button type="button" className="ef-button" onClick={drawerStore.peek}>
            <Icon name="eye" />
            See it on the page
          </button>
        </div>
      ) : null}
      {draftPage && draft && !provisional ? (
        <p className="ef-pane__open">
          <a
            className="ef-link-button"
            href={draftPage}
            target="_blank"
            rel="noopener"
            data-testid="open-draft-page"
          >
            Open the draft’s page in a new tab
          </a>
        </p>
      ) : null}
      {mine?.on && outline && !provisional ? (
        <EditPanel outline={outline} busy={mine.busy} onEdit={(batch) => void mine.onEdit(batch)} />
      ) : null}
      {preview.fixtures || live ? (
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
          caption={label}
          live={live}
        />
      ) : (
        <p className="ef-empty">There’s no sample data to preview {name} with.</p>
      )}
    </section>
  );
}

/** The drawer's entry context (e.g. `{ jobId }` on a job page) as a route context. */
function entryContext(
  context: Readonly<Record<string, string | number | boolean>> | undefined,
): JsonObject {
  return context ? { ...context } : {};
}
