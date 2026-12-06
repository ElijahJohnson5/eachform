import { EachformBreadcrumbs, EachformPage, EachformPageRoutes, pagePlace } from '@eachform/react';
import type {
  JsonObject,
  JsonValue,
  LinkProps,
  PageHref,
  PageNavigate,
  PlacedPage,
} from '@eachform/react';
import {
  PreviewRecordStore,
  createPreviewPageClient,
  previewAudience,
  previewPagePanel,
} from '@eachform/react/preview';
import type {
  PreviewPageSpec,
  PreviewRecord,
  PreviewSample,
  PreviewWrite,
} from '@eachform/react/preview';
import { cn } from 'cn';
import { createContext, use, useMemo, useState } from 'react';

import { IsolatedSurface } from '@/components/preview/preview-surface.tsx';
import { humanize } from '@/lib/vocabulary.ts';

/** The synthetic data an offer's preview renders (the provider's preview fixtures). */
export interface PreviewFixtures {
  readonly pageContext: JsonObject;
  readonly resources: Readonly<Record<string, JsonValue>>;
  readonly records: Readonly<Record<string, readonly PreviewRecord[]>>;
  readonly samples: readonly PreviewSample[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Whether the offer's fixtures document has the shape the preview reads. The control plane
 * validated it when the provider offered the revision; this only keeps a malformed one from
 * crashing the page (it says so instead).
 */
export function isPreviewFixtures(value: unknown): value is PreviewFixtures {
  return (
    isObject(value) &&
    isObject(value['pageContext']) &&
    isObject(value['resources']) &&
    isObject(value['records']) &&
    Object.values(value['records']).every(Array.isArray) &&
    Array.isArray(value['samples']) &&
    value['samples'].every((sample) => isObject(sample) && typeof sample['id'] === 'string')
  );
}

interface Location {
  readonly slug: string;
  readonly context: JsonObject;
}

const Navigate = createContext<(to: Location) => void>(() => {});

/** Feature links move between the previewed pages; nothing navigates away from the Console. */
function PreviewLink({ slug, context, children }: LinkProps) {
  const go = use(Navigate);
  return (
    <button
      type="button"
      style={{
        color: '#4426bd',
        textDecoration: 'underline',
        background: 'none',
        border: 0,
        padding: 0,
        font: 'inherit',
        cursor: 'pointer',
      }}
      onClick={() => go({ slug, context: { ...context } })}
    >
      {children}
    </button>
  );
}

const COMPONENTS = { Link: PreviewLink };

/** Child pages (ADR-0039): each page with its parent's slug (the package names parents by id). */
function placedPages(pages: readonly PreviewPageSpec[]): PlacedPage[] {
  const slugs = new Map(pages.map((page) => [page.id, page.slug]));
  return pages.map((page) => {
    const parent = typeof page.parent === 'string' ? slugs.get(page.parent) : undefined;
    const placed: PlacedPage = { slug: page.slug, title: page.title, tree: page.tree };
    return parent === undefined ? placed : Object.assign(placed, { parent });
  });
}

/** Links render as buttons here: the path only names the page. */
const previewHref: PageHref = (path) => `#${path.join('/')}`;

function describeWrite(write: PreviewWrite): string {
  const name = typeof write.values['name'] === 'string' ? ` “${write.values['name']}”` : '';
  const kind = humanize(write.collection).toLowerCase();
  return write.kind === 'create'
    ? `Would add a ${kind} record${name}.`
    : `Would save the ${kind} record${name}.`;
}

/**
 * A revision's pages on the offer's synthetic records, with the production page renderer, as a
 * chosen sample user sees them. Forms change only an in-memory copy; nothing reaches the tenant.
 */
export function PagePreview({
  feature,
  pages,
  fixtures,
}: {
  feature: string;
  pages: readonly PreviewPageSpec[];
  fixtures: PreviewFixtures;
}) {
  const [sampleId, setSampleId] = useState(fixtures.samples[0]?.id ?? '');
  const [location, setLocation] = useState<Location | null>(
    pages[0] === undefined ? null : { slug: pages[0].slug, context: fixtures.pageContext },
  );
  const [writes, setWrites] = useState<readonly { n: number; write: PreviewWrite }[]>([]);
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
  const placed = useMemo(() => placedPages(pages), [pages]);
  // A form with a return (ADR-0039) moves the preview to that page.
  const navigate = useMemo<PageNavigate>(
    () => (_href, route) => setLocation({ slug: route.slug, context: { ...route.context } }),
    [],
  );
  const access =
    page !== undefined && sample !== undefined ? previewAudience(page, sample) : undefined;
  const panel =
    page !== undefined && location !== null && access?.allowed === true
      ? previewPagePanel(feature, page, store, fixtures.resources, location.context)
      : null;

  const content = useMemo(
    () =>
      page === undefined || access === undefined ? (
        <p className="eachform-text eachform-text--muted">Choose a page.</p>
      ) : !access.allowed ? (
        <p className="eachform-text eachform-text--muted">Not shown: {access.reason}</p>
      ) : panel === null ? (
        <p className="eachform-text eachform-text--muted">
          This page is about a record the sample data does not have.
        </p>
      ) : (
        <Navigate value={setLocation}>
          <EachformBreadcrumbs
            page={{ title: page.title, ...pagePlace(placed, page.slug) }}
            pageContext={location?.context ?? {}}
          />
          <h3 style={{ margin: '0 0 12px', fontSize: 17 }}>{page.title}</h3>
          <EachformPageRoutes href={previewHref} navigate={navigate}>
            <EachformPage
              key={`${sampleId}:${page.slug}:${JSON.stringify(location?.context)}`}
              page={{ slug: page.slug, title: page.title, panel, ...pagePlace(placed, page.slug) }}
              pageContext={location?.context ?? {}}
              surface="custom.page"
              client={client}
              components={COMPONENTS}
            />
          </EachformPageRoutes>
        </Navigate>
      ),
    [page, access, panel, sampleId, location, client, placed, navigate],
  );

  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <nav aria-label="Pages in this revision" className="flex flex-wrap gap-1">
          {pages.map((candidate) => (
            <button
              key={candidate.id}
              type="button"
              aria-current={candidate.slug === location?.slug ? 'page' : undefined}
              className={cn(
                'rounded-md px-2.5 py-1 text-sm text-graphite hover:bg-sunken hover:text-ink focus-visible:ring-3 focus-visible:ring-seal/35 focus-visible:outline-none',
                candidate.slug === location?.slug && 'bg-sunken font-semibold text-ink',
              )}
              onClick={() => setLocation({ slug: candidate.slug, context: fixtures.pageContext })}
            >
              {candidate.title}
            </button>
          ))}
        </nav>
        {fixtures.samples.length > 1 && (
          <label className="flex items-center gap-2 text-sm text-graphite">
            See it as
            <select
              className="rounded-md border border-rule-strong bg-surface px-2 py-1 text-sm text-ink focus-visible:ring-3 focus-visible:ring-seal/25 focus-visible:outline-none"
              value={sampleId}
              onChange={(event) => setSampleId(event.target.value)}
            >
              {fixtures.samples.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.label}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>
      <IsolatedSurface>{content}</IsolatedSurface>
      {writes.length > 0 && (
        <ul
          aria-label="What the preview would have saved"
          className="grid gap-1 text-sm text-graphite"
        >
          {writes.map(({ n, write }) => (
            <li key={n}>{describeWrite(write)} Only in this preview.</li>
          ))}
        </ul>
      )}
    </div>
  );
}
