'use client';

/**
 * A replaceable region of a host screen (ADR-0031). The server resolves it
 * (`EachformServer.resolveRegion`) and renders the host blocks it shows (`regionBlocks`); this
 * component lays them out: the tenant's signed layout (host blocks, rows of `columns`, read-only
 * feature content) or the default, the region's blocks in order. An invalid resolution, a block
 * the host did not supply and any render failure inside the layout give the default, so the page
 * never breaks. While Studio previews a draft of this region in this tab, the draft's layout
 * renders in place under a "Previewing draft" ribbon.
 */

import { useEffect, useEffectEvent, useId, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

import type { HostComponents } from './components.tsx';
import { draftOverride, useDraftRegion } from './draft-override.ts';
import type { DraftOverride, RegionDraft } from './draft-override.ts';
import { DraftRibbon } from './draft-page.tsx';
import { Boundary, PanelTree } from './feature-slot.tsx';
import type { JsonObject, UiTree, ValidPanel } from './protocol.ts';
import { EachformProvider, useEachformConfig } from './provider.tsx';
import type { EachformConfig, EachformErrorEvent } from './provider.tsx';
import type { EntityHref, ValueFormatter } from './render.tsx';
import { checkRegion, defaultRegionTree, regionLayoutProblems } from './validate-region.ts';

export interface EachformRegionProps {
  /** The region's name (a slot of the host contract), e.g. `job.details.main`. */
  readonly name: string;
  /** The region context the server resolved with. A hint, never authorization. */
  readonly context: JsonObject;
  /** What `resolveRegion` returned; checked here before anything renders. */
  readonly resolution: unknown;
  /**
   * The host's block elements, rendered by the host with its own data and checks
   * (`regionBlocks(resolution, elements)` keeps only those shown). Give every block a draft
   * might show when Studio is open (all of them), and only the shown ones otherwise.
   */
  readonly blocks: Readonly<Record<string, ReactNode>>;
  /** Host adapters (e.g. `Columns`), from a `'use client'` module. */
  readonly components?: Partial<HostComponents>;
  readonly formatValue?: ValueFormatter;
  readonly entityHref?: EntityHref;
  readonly onError?: (event: EachformErrorEvent) => void;
}

export function EachformRegion({
  components,
  formatValue,
  entityHref,
  onError,
  ...region
}: EachformRegionProps): ReactNode {
  return (
    <EachformProvider
      {...(components === undefined ? {} : { components })}
      {...(formatValue === undefined ? {} : { formatValue })}
      {...(entityHref === undefined ? {} : { entityHref })}
      {...(onError === undefined ? {} : { onError })}
    >
      <RegionView {...region} />
    </EachformProvider>
  );
}

type RegionViewProps = Pick<EachformRegionProps, 'name' | 'context' | 'resolution' | 'blocks'>;

const NO_DATA: ValidPanel['data'] = {};

/** Renders a region layout tree (validated) with the host's blocks and the panel's data. */
function Layout({
  tree,
  panel,
  name,
  context,
  blocks,
  config,
}: {
  readonly tree: UiTree;
  readonly panel: Omit<ValidPanel, 'tree'>;
  readonly name: string;
  readonly context: JsonObject;
  readonly blocks: Readonly<Record<string, ReactNode>>;
  readonly config: EachformConfig;
}): ReactNode {
  const { Panel } = config.components;
  // Feature content sits in the host's panel card, beside the host's own cards.
  const regionCell = (content: ReactNode): ReactNode => (
    <Panel feature={panel.feature} panelId={panel.panelId}>
      {content}
    </Panel>
  );
  return (
    <div className="eachform-region" data-eachform-region={name}>
      <PanelTree
        panel={{ ...panel, tree }}
        slot={name}
        slotContext={context}
        config={config}
        replacePanel={() => undefined}
        reload={() => undefined}
        blocks={blocks}
        // The host's default has no feature content and no cell markers: a page without a
        // layout renders as the host wrote it.
        {...(panel.feature === '' ? {} : { regionCell })}
      />
    </div>
  );
}

function RegionView({ name, context, resolution, blocks }: RegionViewProps): ReactNode {
  const config = useEachformConfig();
  const supplied = useMemo(() => new Set(Object.keys(blocks)), [blocks]);
  const check = useMemo(
    () => checkRegion(resolution, name, supplied),
    [resolution, name, supplied],
  );
  const draft = useDraftRegion(name);
  const report = useEffectEvent((event: EachformErrorEvent) => config?.onError(event));
  const invalid = check.kind === 'invalid' ? check.message : null;
  useEffect(() => {
    // Reported once per resolution; the message has codes and paths only, never data.
    if (invalid !== null) report({ kind: 'invalid_panel', slot: name, message: invalid });
  }, [invalid, name]);
  if (!config) return null;

  // The default: the region's blocks in order (from the resolution, else those supplied).
  const order = check.kind === 'default' ? check.blocks : [...supplied];
  const fallback = (
    <Layout
      tree={defaultRegionTree(order.filter((block) => supplied.has(block)))}
      panel={{ feature: '', panelId: '', diagnosticId: '', data: NO_DATA }}
      name={name}
      context={context}
      blocks={blocks}
      config={config}
    />
  );
  if (draft) {
    return (
      <DraftRegion
        draft={draft.region}
        override={draft.override}
        name={name}
        context={context}
        blocks={blocks}
        supplied={supplied}
        config={config}
        fallback={fallback}
      />
    );
  }
  if (check.kind !== 'replaced') return fallback;
  return (
    <Boundary
      resetKey={resolution}
      fallback={fallback}
      onError={(error) => {
        config.onError({
          kind: 'render_failed',
          slot: name,
          message: error instanceof Error ? error.message : 'region failed to render',
          feature: check.region.feature,
          error,
        });
      }}
    >
      <Layout
        tree={check.region.panel.tree}
        panel={check.region.panel}
        name={name}
        context={context}
        blocks={blocks}
        config={config}
      />
    </Boundary>
  );
}

type Loaded =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly panel: ValidPanel | null }
  | { readonly state: 'failed' };

/**
 * The draft's layout of the region, in place, under the ribbon: blocks render at once; feature
 * content waits for the draft's data. A failure says so in the frame and never shows the
 * installed layout as if it were the draft.
 */
function DraftRegion({
  draft,
  override,
  name,
  context,
  blocks,
  supplied,
  config,
  fallback,
}: {
  readonly draft: RegionDraft;
  readonly override: DraftOverride;
  readonly name: string;
  readonly context: JsonObject;
  readonly blocks: Readonly<Record<string, ReactNode>>;
  readonly supplied: ReadonlySet<string>;
  readonly config: EachformConfig;
  readonly fallback: ReactNode;
}): ReactNode {
  const ribbonId = useId();
  const tree = draft.tree;
  const keys = tree === null ? [] : Object.keys(tree.data).toSorted();
  const needsData = keys.length > 0;
  // Keyed by what is read, not by the tree: rearranging cells never reloads the data.
  const key = JSON.stringify([override.id, name, context, keys]);
  const [answer, setAnswer] = useState<{ readonly key: string; readonly loaded: Loaded } | null>(
    null,
  );
  const read = useEffectEvent((signal: AbortSignal) => draft.read(context, signal));
  useEffect(() => {
    if (!needsData) return undefined;
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      let loaded: Loaded;
      try {
        loaded = { state: 'ready', panel: await read(controller.signal) };
      } catch {
        loaded = { state: 'failed' };
      }
      if (!controller.signal.aborted) setAnswer({ key, loaded });
    };
    void load();
    return () => controller.abort();
  }, [key, needsData]);
  useEffect(() => draftOverride.show(), []);

  const loaded: Loaded = !needsData
    ? { state: 'ready', panel: null }
    : answer?.key === key
      ? answer.loaded
      : { state: 'loading' };
  const problems = tree === null ? [] : regionLayoutProblems(tree, supplied);
  const missing =
    tree !== null &&
    loaded.state === 'ready' &&
    keys.some((dataKey) => loaded.panel === null || !Object.hasOwn(loaded.panel.data, dataKey));
  let body: ReactNode;
  if (tree === null) {
    body = fallback;
  } else if (problems.length > 0 || loaded.state === 'failed' || missing) {
    body = (
      <p className="eachform-panel-fallback">
        {problems.length > 0
          ? 'This layout places something this page doesn’t have.'
          : 'The draft layout could not be loaded. Try again from Studio.'}
      </p>
    );
  } else if (loaded.state === 'loading') {
    body = (
      <div className="eachform-loading" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
    );
  } else {
    body = (
      <Boundary resetKey={tree} fallback={fallback} onError={() => undefined}>
        <Layout
          tree={tree}
          panel={
            loaded.panel ?? {
              feature: override.feature,
              panelId: name,
              diagnosticId: '',
              data: NO_DATA,
            }
          }
          name={name}
          context={context}
          blocks={blocks}
          config={config}
        />
      </Boundary>
    );
  }
  return (
    <section
      className="eachform-draft eachform-draft--region"
      aria-labelledby={ribbonId}
      aria-busy={loaded.state === 'loading'}
      data-eachform-draft={override.id}
    >
      <DraftRibbon id={ribbonId} label={override.label} note={override.note} />
      <div className="eachform-draft__page">{body}</div>
    </section>
  );
}
