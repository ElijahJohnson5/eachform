'use client';

// The Editor's draft panes, shared with a saved draft read-only (`draft-review.tsx`): what the
// draft changes, with its technical details, and the line that says where the draft stands and
// what to do next.

import type { ReactNode } from 'react';

import { ChangeList } from './changes.tsx';
import type { DraftState } from './editor-state.ts';
import type { PublishFlow } from './publish.tsx';
import type { StudioStatus } from './status.ts';
import type { AuthoringView } from './types.ts';
import { StatusDetail, TechnicalDetails } from './ui.tsx';

export function ChangesPane({ view }: { readonly view: AuthoringView }): ReactNode {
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

export function StatusLine({
  status,
  flow,
  state,
  onEdit,
}: {
  readonly status: StudioStatus;
  readonly flow: PublishFlow;
  readonly state: DraftState;
  /** Back to the conversation; `null` where the draft is read only. */
  readonly onEdit: (() => void) | null;
}): ReactNode {
  const action =
    status.action === 'check-again'
      ? { label: 'Check again', run: flow.start }
      : status.action === 'publish-again'
        ? { label: 'Publish again', run: flow.start }
        : status.action === 'refresh'
          ? { label: 'Check status', run: state.reload }
          : status.action === 'edit' && onEdit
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
