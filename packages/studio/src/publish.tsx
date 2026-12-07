'use client';

// Publishing a draft (ADR-0024 under the hood, one button on top): Publish checks exactly this
// draft (a tested build), then shows what the checked version changes and asks once more before
// the request goes out with the binding the relay gave for it. The person never sees a build, an
// offer or a digest; the control plane still checks every one of them.

import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { ChangeList } from './changes.tsx';
import { PolicyDenied, PolicyOutlook, policyDenial } from './decision.tsx';
import { draftStep } from './draft-build.ts';
import type { DraftStep } from './draft-build.ts';
import type { DraftState } from './editor-state.ts';
import { readAuthoringView, readPreview, readPublication } from './read.ts';
import { problemText, studioRequest } from './request.ts';
import { useStudioSession } from './session.tsx';
import type { PreviewPackage, PublicationDecision } from './types.ts';
import { Busy, Dialog } from './ui.tsx';

export interface PublishFlow {
  readonly step: DraftStep | null;
  readonly dialog: boolean;
  /** Publish (or check again, or publish again): opens the dialog and starts what is needed. */
  readonly start: () => void;
  readonly close: () => void;
}

export function usePublish(state: DraftState): PublishFlow {
  const { client } = useStudioSession();
  const { view, run } = state;
  const [dialog, setDialog] = useState(false);
  const step = view?.draft ? draftStep(view.draft.version, view.candidates ?? []) : null;
  const id = view?.conversation.id;
  const draftVersion = view?.draft?.version;

  const start = useCallback(() => {
    if (!id || draftVersion === undefined || !step) return;
    setDialog(true);
    if (step.kind === 'build') {
      void run(() =>
        studioRequest(
          client,
          `authoring/conversations/${id}/candidates`,
          'POST',
          readAuthoringView,
          {
            body: { draftVersion },
          },
        ),
      );
    }
  }, [client, id, draftVersion, step, run]);

  return { step, dialog, start, close: () => setDialog(false) };
}

/** The publish dialog: checking, then "Publish to your team?" with the checked changes. */
export function PublishDialog({
  flow,
  state,
}: {
  readonly flow: PublishFlow;
  readonly state: DraftState;
}): ReactNode {
  const { client, refresh, words, bootstrap } = useStudioSession();
  const { view, run, busy } = state;
  // Someone who may not draft only closes the dialog; the draft is a teammate's to change.
  const back = bootstrap.canDraft ? 'Change the draft' : 'Back to the draft';
  const { step } = flow;
  const offer = step?.kind === 'review' ? step.offer : null;
  const [preview, setPreview] = useState<PreviewPackage | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [denied, setDenied] = useState<PublicationDecision | null>(null);
  const [sending, setSending] = useState(false);

  // The checked version's review and binding, fetched when the check is done.
  useEffect(() => {
    if (!offer || preview?.offer.id === offer) return undefined;
    const controller = new AbortController();
    studioRequest(client, `offers/${offer}/preview`, 'GET', readPreview, {
      signal: controller.signal,
    }).then(setPreview, (error: unknown) => {
      if (!controller.signal.aborted) setProblem(problemText(error));
    });
    return () => controller.abort();
  }, [client, offer, preview]);

  if (!view?.draft || !step) return null;
  const id = view.conversation.id;
  const reload = async () => {
    await run(() =>
      studioRequest(client, `authoring/conversations/${id}`, 'GET', readAuthoringView),
    );
    void refresh();
  };
  const publish = async (bindingDigest: string, offerId: string) => {
    setSending(true);
    setProblem(null);
    try {
      await studioRequest(client, `offers/${offerId}/publication`, 'POST', readPublication, {
        body: { bindingDigest },
      });
      await reload();
      flow.close();
    } catch (error) {
      // The policy refused it (ADR-0027): say why and what to do instead, in the dialog.
      const denial = policyDenial(error);
      if (denial) {
        setDenied(denial);
        void reload();
      } else {
        setProblem(problemText(error));
      }
    } finally {
      setSending(false);
    }
  };

  let body: ReactNode;
  let footer: ReactNode = null;
  if (denied) {
    body = <PolicyDenied decision={denied} provider={words.provider} />;
    footer = (
      <button type="button" className="ef-button ef-button--primary" onClick={flow.close}>
        {back}
      </button>
    );
  } else if (step.kind === 'build' && step.reason) {
    body = (
      <div className="ef-notice ef-notice--danger" role="alert" data-testid="draft-build-failed">
        <p>This draft didn’t pass the checks: {step.reason}</p>
      </div>
    );
  } else if (step.kind === 'build' && !busy && state.problem) {
    // The check could not start (the request was refused): say why here, not behind the dialog.
    body = (
      <div className="ef-notice ef-notice--danger" role="alert" data-testid="draft-build-refused">
        <p>This draft can’t be checked yet: {state.problem.message}</p>
      </div>
    );
  } else if (step.kind === 'build' || step.kind === 'building') {
    body = (
      <div className="ef-publish__wait">
        <Busy label="Checking your changes…" />
        <p className="ef-hint">
          {words.provider} builds and tests exactly this draft. It takes a minute; you can close
          this and keep working.
        </p>
      </div>
    );
  } else if (step.kind === 'requested') {
    body = <p>This draft was sent for publishing. Its status is at the top of the draft.</p>;
  } else if (!preview || preview.offer.id !== step.offer) {
    body = problem ? null : <Busy label="Getting the checked version…" />;
  } else {
    // The policy's prediction; publishing decides again, so only a predicted denial hides Publish.
    const predictedDenial = preview.decision?.outcome === 'deny';
    body = (
      <>
        <p className="ef-publish__lead">
          Publishing makes this change live for your team as version {preview.offer.version}.
        </p>
        <PolicyOutlook decision={preview.decision} provider={words.provider} />
        <ChangeList review={preview.review} changes={preview.changes} testId="review-changes" />
        {preview.binding ? null : (
          <p className="ef-notice ef-notice--attention" role="alert">
            This version can’t be published: {preview.problem?.message ?? 'it is not available.'}
          </p>
        )}
      </>
    );
    const binding = predictedDenial ? null : preview.binding;
    footer = (
      <>
        <button type="button" className="ef-button" onClick={flow.close}>
          {predictedDenial ? back : 'Not now'}
        </button>
        {binding ? (
          <button
            type="button"
            className="ef-button ef-button--primary"
            aria-disabled={sending || busy || undefined}
            onClick={() => {
              if (!sending && !busy) void publish(binding.digest, preview.offer.id);
            }}
          >
            {sending ? 'Publishing…' : 'Publish'}
          </button>
        ) : null}
      </>
    );
  }
  if (!denied && step.kind === 'build' && (step.reason || (!busy && state.problem))) {
    footer = (
      <>
        <button type="button" className="ef-button" onClick={flow.close}>
          {back}
        </button>
        <button type="button" className="ef-button ef-button--primary" onClick={flow.start}>
          Check again
        </button>
      </>
    );
  }

  return (
    <Dialog
      title={
        denied || (step.kind === 'review' && preview?.decision?.outcome === 'deny')
          ? 'This change can’t be published'
          : step.kind === 'review' && preview
            ? 'Publish to your team?'
            : 'Publish'
      }
      onClose={flow.close}
      footer={footer}
      testId="publish-dialog"
    >
      <div className="ef-publish" data-step={step.kind}>
        {body}
        {problem ? (
          <p className="ef-notice ef-notice--danger" role="alert" data-testid="studio-problem">
            {problem}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
