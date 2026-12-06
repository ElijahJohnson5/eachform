/**
 * A draft's preview package (ADR-0023): the page trees the plan compiler lowered from the checked
 * draft, its storage document and the feature's synthetic fixtures, in the shape the host's
 * preview renderer (`@eachform/react/preview`, ADR-0020) takes. It is never an installable
 * artifact: no build, no signature, no grants. Fixture records of collections the draft does not
 * declare are left out. A panel the draft puts in a host slot (manifest `ui`) is listed with the
 * pages, with its `slot` set and its plan page's id and slug, so it previews like a page.
 */

import type { FeaturePlan } from '@eachform/protocol';

import type { PreviewFixtures } from './fixtures.ts';
import type { LoweredBundle } from './plan/lower.ts';
import { STORAGE_PATH } from './plan/lower.ts';

export interface DraftPreviewPage {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly audience: readonly string[] | null;
  readonly navigation: { readonly label: string; readonly order: number } | null;
  /** The id of the page this one lives under (ADR-0039); `null` for a top page or a panel. */
  readonly parent: string | null;
  /** The host slot a panel goes in; `null` for a page. */
  readonly slot: string | null;
  readonly tree: unknown;
}

/** A region the draft rearranges (ADR-0031): its name, panel id and layout tree. */
export interface DraftPreviewRegion {
  readonly region: string;
  readonly id: string;
  readonly tree: unknown;
}

export interface DraftPreview {
  readonly feature: string;
  readonly pages: readonly DraftPreviewPage[];
  /** The regions the draft rearranges, in region order. */
  readonly regions: readonly DraftPreviewRegion[];
  readonly storage: unknown;
  readonly fixtures: {
    readonly pageContext: Readonly<Record<string, unknown>>;
    readonly resources: Readonly<Record<string, unknown>>;
    readonly records: Readonly<Record<string, readonly unknown[]>>;
    readonly samples: PreviewFixtures['samples'];
    /**
     * Per collection and field, the values of choice fields in declared order: how sample lists
     * sorted by a choice are ordered (ADR-0035).
     */
    readonly choices: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
  } | null;
}

/** The choice fields of a storage document's collections, in declared order. */
function choicesOf(
  storage: unknown,
): Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> {
  const out: Record<string, Record<string, readonly string[]>> = {};
  const collections: unknown =
    typeof storage === 'object' && storage !== null ? Reflect.get(storage, 'collections') : null;
  if (typeof collections !== 'object' || collections === null) return out;
  for (const [name, collection] of Object.entries(collections)) {
    const record: unknown =
      typeof collection === 'object' && collection !== null
        ? Reflect.get(collection, 'record')
        : null;
    const properties: unknown =
      typeof record === 'object' && record !== null ? Reflect.get(record, 'properties') : null;
    if (typeof properties !== 'object' || properties === null) continue;
    for (const [field, schema] of Object.entries(properties)) {
      const values: unknown =
        typeof schema === 'object' && schema !== null ? Reflect.get(schema, 'enum') : undefined;
      if (Array.isArray(values) && values.every((value) => typeof value === 'string')) {
        out[name] = { ...out[name], [field]: values };
      }
    }
  }
  return out;
}

/** The preview package of a lowered draft; `plan` names its panels' pages. */
export function previewOf(
  bundle: LoweredBundle,
  fixtures: PreviewFixtures | undefined,
  plan?: FeaturePlan,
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
      parent: page.parent ?? null,
      slot: null,
      tree: text === undefined ? null : JSON.parse(text),
    });
  }
  for (const [slot, file] of Object.entries(bundle.manifest.ui)) {
    if (file === undefined) continue;
    const text = files.get(file.path);
    // The panel's plan page: `ui/<page id>.json` (`lower.ts`).
    const id = file.path.replace(/^ui\//, '').replace(/\.json$/, '');
    const planned = plan?.pages[id];
    if (planned === undefined) continue;
    pages.push({
      id,
      slug: planned.slug,
      title: planned.title,
      audience: null,
      navigation: null,
      parent: null,
      slot,
      tree: text === undefined ? null : JSON.parse(text),
    });
  }
  const regions: DraftPreviewRegion[] = [];
  for (const [region, ref] of Object.entries(bundle.manifest.ui)) {
    const text = ref === undefined ? undefined : files.get(ref.path);
    if (ref === undefined || text === undefined) continue;
    const id = ref.path.replace(/^.*\//, '').replace(/\.json$/, '');
    regions.push({ region, id, tree: JSON.parse(text) });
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
    regions,
    storage,
    fixtures: fixtures
      ? {
          pageContext: fixtures.pageContext,
          resources: fixtures.resources,
          records: Object.fromEntries(
            Object.entries(fixtures.records).filter(([name]) => collections.has(name)),
          ),
          samples: fixtures.samples,
          choices: choicesOf(storage),
        }
      : null,
  };
}
