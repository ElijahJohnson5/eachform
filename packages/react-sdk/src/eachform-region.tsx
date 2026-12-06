'use client';

import { useEffect, useEffectEvent, useMemo, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';

import type { HostComponents } from './components.tsx';
import { Boundary, PanelTree } from './feature-slot.tsx';
import type { JsonObject, ValidPanel } from './protocol.ts';
import { EachformProvider, useEachformConfig } from './provider.tsx';
import type { EachformConfig, EachformErrorEvent } from './provider.tsx';
import type { EntityHref, ValueFormatter } from './render.tsx';
import { checkRegion } from './validate-region.ts';
import type { RegionCell, ValidRegion } from './validate-region.ts';
import { isPlainObject, validatePanel } from './validate.ts';

/** One row of a replacement: its cells side by side on a wide screen, stacked on a narrow one. */
export interface RegionRowProps {
  /** Number of cells in the row (1-3). */
  readonly cells: number;
  readonly children: ReactNode;
}

/** One cell: a host block or the occupying feature's panel. */
export interface RegionCellProps {
  readonly kind: 'block' | 'panel';
  /** The block name or panel id. */
  readonly name: string;
  readonly children: ReactNode;
}

/** The host's layout adapters for replacements (from a `'use client'` module). */
export interface RegionComponents {
  readonly Row: ComponentType<RegionRowProps>;
  readonly Cell: ComponentType<RegionCellProps>;
}

function DefaultRegionRow({ cells, children }: RegionRowProps): ReactNode {
  return (
    <div
      data-eachform-region-row=""
      style={{
        display: 'grid',
        gap: '1.5rem',
        gridTemplateColumns:
          cells === 1 ? 'minmax(0, 1fr)' : 'repeat(auto-fit, minmax(min(100%, 18rem), 1fr))',
      }}
    >
      {children}
    </div>
  );
}

function DefaultRegionCell({ children }: RegionCellProps): ReactNode {
  return <div style={{ minWidth: 0 }}>{children}</div>;
}

export const defaultRegionComponents: RegionComponents = {
  Row: DefaultRegionRow,
  Cell: DefaultRegionCell,
};

export interface EachformRegionProps {
  /** The region's name (a slot of the host contract), e.g. `job.details.main`. */
  readonly name: string;
  /**
   * The region context the server resolved with (forms in the feature's panel submit with it). A
   * hint, never authorization: the server re-resolves everything it names.
   */
  readonly context: JsonObject;
  /** What `experimentalResolveRegion` returned; checked here before anything renders. */
  readonly resolution: unknown;
  /**
   * The host's block elements, rendered on the server by the host with its own data and checks
   * (`regionBlocks` builds only the placed ones). A placed block missing here is a failure.
   */
  readonly blocks?: Readonly<Record<string, ReactNode>>;
  /** The host's default for the region: shown unless a valid replacement renders. */
  readonly children?: ReactNode;
  /** Same-origin slot route (reloading the feature's panel). Default `/api/eachform/slots`. */
  readonly endpoint?: string;
  /** Host adapters for the feature's panel, from a `'use client'` module. */
  readonly components?: Partial<HostComponents>;
  /** Host layout adapters, from a `'use client'` module. */
  readonly regionComponents?: Partial<RegionComponents>;
  readonly formatValue?: ValueFormatter;
  readonly entityHref?: EntityHref;
  readonly onError?: (event: EachformErrorEvent) => void;
}

/**
 * **EXPERIMENTAL** (E6-x, ADR-0031 tentative). A host region that a tenant's replacement may
 * reshape: host blocks and the occupying feature's panel in the replacement's rows. Renders
 * `children` (the host's default) for a default resolution, an invalid one, a placed block the
 * host did not supply, and any render failure inside the replacement.
 */
export function EachformRegion({
  endpoint,
  components,
  formatValue,
  entityHref,
  onError,
  ...region
}: EachformRegionProps): ReactNode {
  return (
    <EachformProvider
      {...(endpoint === undefined ? {} : { endpoint })}
      {...(components === undefined ? {} : { components })}
      {...(formatValue === undefined ? {} : { formatValue })}
      {...(entityHref === undefined ? {} : { entityHref })}
      {...(onError === undefined ? {} : { onError })}
    >
      <RegionView {...region} />
    </EachformProvider>
  );
}

type RegionViewProps = Pick<
  EachformRegionProps,
  'name' | 'context' | 'resolution' | 'blocks' | 'children' | 'regionComponents'
>;

function RegionView({
  name,
  context,
  resolution,
  blocks,
  children,
  regionComponents,
}: RegionViewProps): ReactNode {
  const config = useEachformConfig();
  const supplied = useMemo(() => new Set(Object.keys(blocks ?? {})), [blocks]);
  const check = useMemo(
    () => checkRegion(resolution, name, supplied),
    [resolution, name, supplied],
  );
  // Panels reloaded through the slot route (a form whose record changed elsewhere); `null` when
  // a reload no longer serves a placed panel: the replacement then gives way to the default.
  const [reloaded, setReloaded] = useState<{
    readonly source: unknown;
    readonly panels: ReadonlyMap<string, ValidPanel> | null;
  } | null>(null);
  const report = useEffectEvent((event: EachformErrorEvent) => config?.onError(event));

  const invalid = check.kind === 'invalid' ? check.message : null;
  useEffect(() => {
    // Reported once per resolution; the message has codes and paths only, never data.
    if (invalid !== null) report({ kind: 'invalid_panel', slot: name, message: invalid });
  }, [invalid, name]);

  if (!config || check.kind !== 'replaced') return children;
  const current =
    reloaded !== null && reloaded.source === resolution ? reloaded.panels : check.region.panels;
  if (current === null) return children;

  const reload = (): void => {
    void reloadPanels(config, name, context, check.region).then((panels) =>
      setReloaded({ source: resolution, panels }),
    );
  };
  const { Row, Cell } = { ...defaultRegionComponents, ...regionComponents };
  return (
    <Boundary
      resetKey={resolution}
      fallback={children}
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
      {check.region.rows.map((row, index) => (
        // Rows have no identity beyond their position in the layout.
        // oxlint-disable-next-line react/no-array-index-key
        <Row key={index} cells={row.cells.length}>
          {row.cells.map((cell) => (
            <Cell
              key={cellKey(cell)}
              kind={'block' in cell ? 'block' : 'panel'}
              name={cellName(cell)}
            >
              {'block' in cell ? (
                blocks?.[cell.block]
              ) : (
                <RegionPanel
                  panel={current.get(cell.panel)}
                  slot={name}
                  slotContext={context}
                  config={config}
                  reload={reload}
                />
              )}
            </Cell>
          ))}
        </Row>
      ))}
    </Boundary>
  );
}

function cellKey(cell: RegionCell): string {
  return 'block' in cell ? `block:${cell.block}` : `panel:${cell.panel}`;
}

function cellName(cell: RegionCell): string {
  return 'block' in cell ? cell.block : cell.panel;
}

/**
 * The placed panels as the slot route serves them now, or `null` when one is no longer served
 * or invalid. A failed request keeps the current panels.
 */
async function reloadPanels(
  config: EachformConfig,
  name: string,
  context: JsonObject,
  region: ValidRegion,
): Promise<ReadonlyMap<string, ValidPanel> | null> {
  let response;
  try {
    response = await config.client.fetchSlot({ slot: name, slotContext: context });
  } catch (error) {
    config.onError({
      kind: 'request_failed',
      slot: name,
      message: error instanceof Error ? error.message : 'region reload failed',
      error,
    });
    return region.panels;
  }
  const panels = new Map<string, ValidPanel>();
  for (const id of region.panels.keys()) {
    const raw = response.panels.find(
      (panel) =>
        isPlainObject(panel) && panel['feature'] === region.feature && panel['panelId'] === id,
    );
    const checked = raw === undefined ? null : validatePanel(raw);
    if (checked === null || !checked.ok) return null;
    panels.set(id, checked.value);
  }
  return panels;
}

/** A placed panel, without a boundary of its own: a failure gives the region its default. */
function RegionPanel({
  panel,
  slot,
  slotContext,
  config,
  reload,
}: {
  readonly panel: ValidPanel | undefined;
  readonly slot: string;
  readonly slotContext: JsonObject;
  readonly config: EachformConfig;
  readonly reload: () => void;
}): ReactNode {
  const [replacement, setReplacement] = useState<{
    readonly source: ValidPanel;
    readonly panel: ValidPanel;
  } | null>(null);
  // checkRegion guarantees every placed panel; throwing hands the region to its default.
  if (panel === undefined) throw new Error('placed panel missing');
  const value = replacement?.source === panel ? replacement.panel : panel;
  const { Panel: Wrapper } = config.components;
  return (
    <Wrapper feature={value.feature} panelId={value.panelId}>
      <PanelTree
        panel={value}
        slot={slot}
        slotContext={slotContext}
        config={config}
        replacePanel={(next) => setReplacement({ source: panel, panel: next })}
        reload={reload}
      />
    </Wrapper>
  );
}
