'use client';

// The interactive preview: choose who to see it as and which page, and use the page on an
// in-memory copy of the sample records. It renders through the production page renderer and the
// host's own components, so it looks the way the published change will. Never fetches; nothing
// reaches the host or the organization's records.

import { EachformPage } from '@eachform/react';
import type { HostComponents, JsonObject, LinkProps } from '@eachform/react';
import {
  PreviewRecordStore,
  createPreviewPageClient,
  previewAudience,
  previewPagePanel,
} from '@eachform/react/preview';
import type { PreviewPageSpec, PreviewWrite } from '@eachform/react/preview';
import { createContext, use, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import { useStudioConfig } from './config.tsx';
import type { PreviewFixtureData } from './types.ts';

interface Location {
  readonly slug: string;
  readonly context: JsonObject;
}

const Navigate = createContext<(to: Location) => void>(() => {});

/** Feature links move between the previewed pages; nothing navigates away from Studio. */
function PreviewLink({ slug, context, children }: LinkProps): ReactNode {
  const go = use(Navigate);
  return (
    <button
      type="button"
      className="eachform-link eachform-link--action"
      dir="auto"
      onClick={() => go({ slug, context: { ...context } })}
    >
      {children}
    </button>
  );
}

function describeWrite(write: PreviewWrite): string {
  const name = typeof write.values['name'] === 'string' ? ` “${write.values['name']}”` : '';
  return write.kind === 'create'
    ? `Would add ${write.collection} record${name}.`
    : `Would save ${write.collection} record${name}.`;
}

export interface PreviewCanvasProps {
  readonly feature: string;
  readonly pages: readonly PreviewPageSpec[];
  readonly fixtures: PreviewFixtureData;
  readonly initialSlug?: string | undefined;
  /** Shows a draft (a tracing-paper frame) rather than what is live. */
  readonly draft: boolean;
  /** Shows what Studio is changing right now, not saved yet (E3-b). */
  readonly provisional?: boolean;
  /** What the frame shows, e.g. "Draft 2, with sample data". */
  readonly caption: string;
}

export function PreviewCanvas({
  feature,
  pages,
  fixtures,
  initialSlug,
  draft,
  provisional = false,
  caption,
}: PreviewCanvasProps): ReactNode {
  const groupName = useId();
  const hostComponents = useStudioConfig().components;
  const components = useMemo<Partial<HostComponents>>(
    () => ({ ...hostComponents, Link: PreviewLink }),
    [hostComponents],
  );
  const firstPage = pages.find((page) => page.slug === initialSlug) ?? pages[0];
  const [sampleId, setSampleId] = useState(fixtures.samples[0]?.id ?? '');
  const [location, setLocation] = useState<Location | null>(
    firstPage ? { slug: firstPage.slug, context: fixtures.pageContext } : null,
  );
  const [writes, setWrites] = useState<readonly { n: number; write: PreviewWrite }[]>([]);
  // One in-memory copy per preview; closing the preview drops it.
  const store = useMemo(() => new PreviewRecordStore(fixtures.records), [fixtures.records]);
  const client = useMemo(
    () =>
      createPreviewPageClient({
        feature,
        pages,
        store,
        resources: fixtures.resources,
        onWrite: (write) =>
          setWrites((previous) => [...previous, { n: previous.length + 1, write }]),
      }),
    [feature, pages, store, fixtures.resources],
  );
  const sample = fixtures.samples.find((candidate) => candidate.id === sampleId);
  const page = pages.find((candidate) => candidate.slug === location?.slug);
  const access = page && sample ? previewAudience(page, sample) : undefined;
  // Recomputed on every render (a preview write re-renders), so the page shows what a user
  // would see next.
  const panel =
    page && location && access?.allowed
      ? previewPagePanel(feature, page, store, fixtures.resources, location.context)
      : null;

  return (
    <div className="ef-preview">
      <div className="ef-preview__controls">
        <fieldset className="ef-segmented">
          <legend className="ef-segmented__legend">See it as</legend>
          {fixtures.samples.map((candidate) => (
            <label key={candidate.id} className="ef-segmented__option">
              <input
                type="radio"
                name={groupName}
                value={candidate.id}
                checked={candidate.id === sampleId}
                onChange={() => setSampleId(candidate.id)}
              />
              <span>{candidate.label}</span>
            </label>
          ))}
        </fieldset>
        <nav aria-label="Preview pages" className="ef-preview__pages">
          {pages.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              className="ef-page-tab"
              aria-current={candidate.slug === location?.slug ? 'page' : undefined}
              onClick={() => setLocation({ slug: candidate.slug, context: fixtures.pageContext })}
            >
              {candidate.title}
            </button>
          ))}
        </nav>
      </div>

      <div
        className={`ef-stage${draft ? ' ef-stage--draft' : ''}${provisional ? ' ef-stage--provisional' : ''}`}
        data-provisional={provisional || undefined}
      >
        <p className="ef-stage__caption">{caption}</p>
        <div data-testid="preview-page" className="ef-sheet">
          {!page || !access ? (
            <p className="ef-empty">Choose a page.</p>
          ) : !access.allowed ? (
            <output data-testid="preview-blocked" className="ef-sheet__blocked">
              Not shown: {access.reason}
            </output>
          ) : panel === null ? (
            <output className="ef-empty">
              This page is about a record the sample data doesn’t have.
            </output>
          ) : (
            <>
              <h3 className="ef-sheet__title">{page.title}</h3>
              <Navigate value={setLocation}>
                <EachformPage
                  key={`${sampleId}:${page.slug}:${JSON.stringify(location?.context)}`}
                  page={{ slug: page.slug, title: page.title, panel }}
                  pageContext={location?.context ?? {}}
                  surface="custom.page"
                  client={client}
                  components={components}
                />
              </Navigate>
            </>
          )}
        </div>
      </div>
      {writes.length > 0 ? (
        <ul aria-label="Preview changes" className="ef-preview__writes">
          {writes.map(({ n, write }) => (
            <li key={n}>{describeWrite(write)} Only in this preview.</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
