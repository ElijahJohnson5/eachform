'use client';

import type { ReactNode } from 'react';
import { useCallback, useEffect, useState } from 'react';

import type { AuthoringView, DraftBuild, PublicationState } from './studio-authoring-view.ts';
import { readAuthoringView as readView } from './studio-authoring-view.ts';
import { useStudioConfig } from './studio-config.tsx';
import { draftStep, following } from './studio-draft-build.ts';
import { StudioPreview } from './studio-preview.tsx';
import type { PreviewPackage } from './studio-preview.tsx';
import { STATE_TEXT, readPreview, readPublication } from './studio-publishing.tsx';
import { studioRequest } from './studio-request.ts';
import type { StudioInstance } from './studio-request.ts';

const POLL_MS = 2000;

function PublicationNote({ publication }: { readonly publication: PublicationState }) {
  const failed = ['refused', 'stale', 'failed'].includes(publication.state);
  return (
    <p data-testid="draft-publication" data-state={publication.state} className="text-sm">
      <span className={failed ? 'text-red-800' : 'text-slate-700'}>
        {STATE_TEXT[publication.state] ?? publication.state}
      </span>
      {publication.reason ? <span className="text-slate-600"> — {publication.reason}</span> : null}
      {publication.nextStep ? (
        <span className="block text-slate-600">{publication.nextStep}</span>
      ) : null}
    </p>
  );
}

/**
 * Publishing a saved draft (ADR-0024): build exactly that draft for review, review the tested
 * build, and ask the provider to publish it. The provider approves and installs; until then the
 * installed revision keeps running.
 */
export function DraftPublishing({
  instance,
  view,
  busy,
  run,
  follow: followView,
  onPublicationChanged,
}: {
  readonly instance: StudioInstance;
  readonly view: AuthoringView;
  readonly busy: boolean;
  /** Runs a request that answers with the conversation (and shows its problem, if any). */
  readonly run: (action: () => Promise<AuthoringView>) => Promise<void>;
  /** Reloads the conversation quietly while a build or request is followed. */
  readonly follow: (action: () => Promise<AuthoringView>) => Promise<void>;
  readonly onPublicationChanged: () => void;
}): ReactNode {
  const { provider } = useStudioConfig();
  const [preview, setPreview] = useState<PreviewPackage | null>(null);
  const { draft, conversation } = view;
  const builds: readonly DraftBuild[] = view.candidates ?? [];
  const step = draft ? draftStep(draft.version, builds) : null;
  const build = builds.find((candidate) => candidate.draftVersion === draft?.version);
  const id = conversation.id;
  const reload = useCallback(
    () =>
      followView(() => studioRequest(instance, `authoring/conversations/${id}`, 'GET', readView)),
    [instance, id, followView],
  );
  const follow = step !== null && following(step);
  useEffect(() => {
    const timer = follow ? setInterval(() => void reload(), POLL_MS) : undefined;
    return () => clearInterval(timer);
  }, [follow, reload]);

  if (!draft || !step) return null;
  const buildDraft = () =>
    run(() =>
      studioRequest(instance, `authoring/conversations/${id}/candidates`, 'POST', readView, {
        body: { draftVersion: draft.version },
      }),
    );
  const review = (offer: string) =>
    run(async () => {
      setPreview(await studioRequest(instance, `offers/${offer}/preview`, 'GET', readPreview));
      return view;
    });
  const request = (offer: string, bindingDigest: string) =>
    run(async () => {
      await studioRequest(instance, `offers/${offer}/publication`, 'POST', readPublication, {
        body: { bindingDigest },
      });
      setPreview(null);
      onPublicationChanged();
      return studioRequest(instance, `authoring/conversations/${id}`, 'GET', readView);
    });

  return (
    <section
      aria-labelledby="draft-publishing-title"
      data-testid="draft-publishing"
      data-step={step.kind}
      className="space-y-3 rounded-lg border border-slate-200 bg-white p-5"
    >
      <h3 id="draft-publishing-title" className="font-semibold">
        Publish draft {draft.version}
      </h3>
      {step.kind === 'build' ? (
        <>
          {step.reason ? (
            <p role="alert" data-testid="draft-build-failed" className="text-sm text-red-800">
              {step.reason}
            </p>
          ) : (
            <p className="text-sm text-slate-600">
              {provider} builds and tests exactly this draft. You review the tested build before
              asking your provider to publish it; your installed revision keeps running.
            </p>
          )}
          <button
            type="button"
            className="rounded-md bg-blue-800 px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
            disabled={busy || !conversation.current}
            onClick={() => void buildDraft()}
          >
            {step.again
              ? `Build draft ${draft.version} again`
              : `Build draft ${draft.version} for review`}
          </button>
        </>
      ) : step.kind === 'building' ? (
        <output className="block text-sm text-slate-700">
          Building and testing draft {draft.version}…
        </output>
      ) : (
        <>
          <p className="text-sm text-slate-700">
            Draft {draft.version} was built and tested. Review the build before you request it.
          </p>
          {build?.publication ? <PublicationNote publication={build.publication} /> : null}
          {step.kind === 'review' ? (
            <button
              type="button"
              className="rounded-md bg-blue-800 px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
              disabled={busy}
              onClick={() => void review(step.offer)}
            >
              Review build
            </button>
          ) : null}
        </>
      )}
      {preview && step.kind === 'review' ? (
        <StudioPreview
          preview={preview}
          onClose={() => setPreview(null)}
          onRequest={(digest) => void request(step.offer, digest)}
          requesting={busy}
        />
      ) : null}
    </section>
  );
}
