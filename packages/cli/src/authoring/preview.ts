/**
 * A draft's preview package (ADR-0023): the page trees the plan compiler lowered from the checked
 * draft, its storage document and the feature's synthetic fixtures, in the shape the host's
 * preview renderer (`@eachform/react/preview`, ADR-0020) takes. It is never an installable
 * artifact: no build, no signature, no grants. Fixture records of collections the draft does not
 * declare are left out.
 */

import type { LoweredBundle } from '../plan/lower.ts';
import { STORAGE_PATH } from '../plan/lower.ts';
import type { PreviewFixtures } from './fixtures.ts';

export interface DraftPreviewPage {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly audience: readonly string[] | null;
  readonly navigation: { readonly label: string; readonly order: number } | null;
  readonly tree: unknown;
}

export interface DraftPreview {
  readonly feature: string;
  readonly pages: readonly DraftPreviewPage[];
  readonly storage: unknown;
  readonly fixtures: {
    readonly pageContext: Readonly<Record<string, unknown>>;
    readonly resources: Readonly<Record<string, unknown>>;
    readonly records: Readonly<Record<string, readonly unknown[]>>;
    readonly samples: PreviewFixtures['samples'];
  } | null;
}

/** The preview package of a lowered draft. */
export function previewOf(
  bundle: LoweredBundle,
  fixtures: PreviewFixtures | undefined,
): DraftPreview {
  const files = new Map(bundle.files.map((file) => [file.path, file.text]));
  const manifestPages = bundle.manifest.pages ?? {};
  const pages: DraftPreviewPage[] = [];
  for (const [id, page] of Object.entries(manifestPages)) {
    if (page === undefined) continue;
    const text = files.get(page.ui.path);
    pages.push({
      id,
      slug: page.slug,
      title: page.title,
      audience: page.audience?.roles ?? null,
      navigation: page.navigation ?? null,
      tree: text === undefined ? null : JSON.parse(text),
    });
  }
  const storageText = files.get(STORAGE_PATH);
  const storage: unknown = storageText === undefined ? null : JSON.parse(storageText);
  const collections = new Set(
    Object.keys(
      typeof storage === 'object' && storage !== null && 'collections' in storage
        ? (storage.collections ?? {})
        : {},
    ),
  );
  return {
    feature: bundle.manifest.id,
    pages,
    storage,
    fixtures: fixtures
      ? {
          pageContext: fixtures.pageContext,
          resources: fixtures.resources,
          records: Object.fromEntries(
            Object.entries(fixtures.records).filter(([name]) => collections.has(name)),
          ),
          samples: fixtures.samples,
        }
      : null,
  };
}
