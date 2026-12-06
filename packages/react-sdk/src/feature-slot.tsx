'use client';

import { Component, useEffect, useEffectEvent, useMemo, useState } from 'react';
import type { ErrorInfo, ReactNode } from 'react';

import type { HostComponents } from './components.tsx';
import { useDraftSlot } from './draft-override.ts';
import { DraftPage } from './draft-page.tsx';
import { PanelRuntimeContext } from './forms.tsx';
import type { PanelRuntime } from './forms.tsx';
import type { JsonObject, ValidPanel } from './protocol.ts';
import type { EachformConfig, EachformErrorEvent, PanelErrorDisplay } from './provider.tsx';
import { useEachformConfig } from './provider.tsx';
import { renderTree } from './render.tsx';
import type { RenderOptions } from './render.tsx';
import { useServerStateChange } from './server-state.tsx';
import { diagnosticIdOf, isJsonObject, isPlainObject, validatePanel } from './validate.ts';

export interface FeatureSlotProps {
  /** Slot name from the host contract, e.g. `job.details.sidebar`. */
  readonly name: string;
  /**
   * Slot context sent to the host route, e.g. `{ jobId }`. It is a **hint, not authorization**:
   * the host server derives tenant and actor from its session and must re-authorize every id in
   * here. It must be plain JSON; it is compared by value, so passing a new but equal object on
   * every render does not refetch.
   */
  readonly context?: JsonObject;
  /** Shown while the slot loads (default: nothing, so the host layout does not jump). */
  readonly loading?: ReactNode;
  /** Overrides the provider's `panelErrors` for this slot. */
  readonly panelErrors?: PanelErrorDisplay;
}

class NotJson extends Error {}

/** A draft panel previews only: nothing to replace or reload. */
const noop = (): void => undefined;

/**
 * Canonical JSON of the slot context (object keys sorted), used both as the request body and as
 * the effect dependency. Throws {@link NotJson} for anything that would not round-trip.
 */
export function contextKey(context: unknown): string {
  const seen = new Set<object>();
  const write = (value: unknown): string => {
    if (value === null || typeof value === 'boolean') return JSON.stringify(value);
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new NotJson('non-finite number');
      return JSON.stringify(value);
    }
    if (typeof value === 'string') {
      if (!value.isWellFormed()) throw new NotJson('lone surrogate');
      return JSON.stringify(value);
    }
    if (typeof value !== 'object') throw new NotJson(`unsupported ${typeof value}`);
    if (seen.has(value)) throw new NotJson('cycle');
    seen.add(value);
    let out: string;
    if (Array.isArray(value)) {
      out = `[${value.map(write).join(',')}]`;
    } else if (isPlainObject(value)) {
      // Like JSON.stringify, properties whose value is `undefined` are left out.
      const entries = Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .toSorted()
        .map((key) => `${JSON.stringify(key)}:${write(value[key])}`);
      out = `{${entries.join(',')}}`;
    } else {
      throw new NotJson('not a plain object');
    }
    seen.delete(value);
    return out;
  };
  const root = context ?? {};
  if (!isPlainObject(root)) throw new NotJson('context must be an object');
  return write(root);
}

type SlotState =
  | {
      readonly key: string;
      readonly status: 'ready';
      readonly panels: readonly unknown[];
      readonly slotContext: JsonObject;
      /** The reload generation the response belongs to (0 for the first load). */
      readonly generation: number;
    }
  | { readonly key: string; readonly status: 'error' };

/**
 * Renders the feature panels installed for this slot, through the host's component mapping.
 * Renders nothing when no panel is installed, while loading (unless `loading` is set), when the
 * request fails, or outside an `EachformProvider`. A bad panel never breaks the host page: it is
 * replaced by the host's `PanelFallback` (or hidden) and reported to `onError`.
 */
export function FeatureSlot({
  name,
  context,
  loading = null,
  panelErrors,
}: FeatureSlotProps): ReactNode {
  const config = useEachformConfig();
  const [state, setState] = useState<SlotState | null>(null);
  // Bumped to fetch the slot again (a form whose record changed elsewhere asks for it). The
  // current panels stay up until the new response lands.
  const [generation, setGeneration] = useState(0);

  let key: string | null = null;
  try {
    key = contextKey(context);
  } catch {
    key = null;
  }
  const requestKey = key === null ? null : `${name}\n${key}`;

  const report = useEffectEvent((event: EachformErrorEvent) => config?.onError(event));
  const client = config?.client;
  const draft = useDraftSlot(name);

  useEffect(() => {
    if (!client) {
      console.error('[eachform] <FeatureSlot> must be rendered inside <EachformProvider>');
      return undefined;
    }
    if (key === null || requestKey === null) {
      report({ kind: 'invalid_context', slot: name, message: 'slot context is not plain JSON' });
      return undefined;
    }
    // The canonical key is the request body: equal contexts produce byte-identical requests.
    const slotContext: unknown = JSON.parse(key);
    if (!isJsonObject(slotContext)) return undefined;
    const controller = new AbortController();
    const load = async (): Promise<void> => {
      try {
        const response = await client.fetchSlot(
          { slot: name, slotContext },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setState({
          key: requestKey,
          status: 'ready',
          panels: response.panels,
          slotContext,
          generation,
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        report({
          kind: 'request_failed',
          slot: name,
          message: error instanceof Error ? error.message : 'slot request failed',
          error,
        });
        // A failed reload keeps the panels already shown for the same slot and context.
        setState((current) =>
          current?.key === requestKey && current.status === 'ready'
            ? current
            : { key: requestKey, status: 'error' },
        );
      }
    };
    void load();
    return () => controller.abort();
  }, [client, name, key, requestKey, generation]);

  if (!config || requestKey === null) return null;
  // Preview in place (Studio "Add something here"): the draft's panel for this slot, in place of
  // the feature's installed one; the other features' panels stay.
  if (draft !== null && key !== null) {
    const slotContext: unknown = JSON.parse(key);
    if (!isJsonObject(slotContext)) return null;
    const others =
      state?.key === requestKey && state.status === 'ready'
        ? state.panels.filter((panel) => identify(panel).feature !== draft.override.feature)
        : [];
    return (
      <>
        {others.length > 0 ? (
          <FeatureSlotPanels
            name={name}
            panels={others}
            slotContext={slotContext}
            config={config}
            display={panelErrors ?? config.panelErrors}
            reload={() => setGeneration((current) => current + 1)}
            resetKey={state}
          />
        ) : null}
        <DraftPage
          override={draft.override}
          slug={draft.slug}
          surface={name}
          pageContext={slotContext}
          onError={config.onError}
          render={(panel) => (
            <PanelTree
              panel={panel}
              slot={name}
              slotContext={slotContext}
              config={config}
              replacePanel={noop}
              reload={noop}
            />
          )}
        />
      </>
    );
  }
  // State from a previous name/context is stale: show the loading state until the new one lands.
  if (state?.key !== requestKey) return loading;
  if (state.status === 'error' || state.panels.length === 0) return null;

  return (
    <FeatureSlotPanels
      name={name}
      panels={state.panels}
      slotContext={state.slotContext}
      config={config}
      display={panelErrors ?? config.panelErrors}
      reload={() => setGeneration((current) => current + 1)}
      resetKey={state}
    />
  );
}

/** The slot's panels, each in its own boundary, and the whole list in one. */
function FeatureSlotPanels({
  name,
  panels,
  slotContext,
  config,
  display,
  reload,
  resetKey,
}: {
  readonly name: string;
  readonly panels: readonly unknown[];
  readonly slotContext: JsonObject;
  readonly config: EachformConfig;
  readonly display: PanelErrorDisplay;
  readonly reload: () => void;
  readonly resetKey: unknown;
}): ReactNode {
  return (
    <Boundary
      resetKey={resetKey}
      fallback={null}
      onError={(error) => {
        config.onError({
          kind: 'render_failed',
          slot: name,
          message: error instanceof Error ? error.message : 'slot failed to render',
          error,
        });
      }}
    >
      {panels.map((panel, index) => (
        <Panel
          // Panels have no stable identity beyond their position in one response.
          // oxlint-disable-next-line react/no-array-index-key
          key={index}
          panel={panel}
          slot={name}
          slotContext={slotContext}
          config={config}
          display={display}
          reload={reload}
        />
      ))}
    </Boundary>
  );
}

interface PanelProps {
  readonly panel: unknown;
  readonly slot: string;
  readonly slotContext: JsonObject;
  readonly config: EachformConfig;
  readonly display: PanelErrorDisplay;
  readonly reload: () => void;
}

/** A panel shown in place of the slot response's one, after a submit refreshed it. */
interface Replacement {
  /** The response's panel it replaces; a new response drops the replacement. */
  readonly source: unknown;
  readonly panel: ValidPanel;
}

function Panel({ panel, slot, slotContext, config, display, reload }: PanelProps): ReactNode {
  const result = useMemo(() => validatePanel(panel), [panel]);
  const [replacement, setReplacement] = useState<Replacement | null>(null);
  const report = useEffectEvent((event: EachformErrorEvent) => config.onError(event));

  useEffect(() => {
    if (result.ok) return;
    const ids = identify(panel);
    report({
      kind: 'invalid_panel',
      slot,
      message: `${result.code} at ${result.path}: ${result.message}`,
      ...ids,
    });
  }, [result, panel, slot]);

  const { Panel: Wrapper } = config.components;
  if (!result.ok) {
    if (display === 'hide') return null;
    const { feature, panelId } = identify(panel);
    return (
      <Wrapper
        {...(feature === undefined ? {} : { feature })}
        {...(panelId === undefined ? {} : { panelId })}
      >
        <Fallback components={config.components} diagnosticId={diagnosticIdOf(panel)} />
      </Wrapper>
    );
  }
  const value =
    replacement !== null && replacement.source === panel ? replacement.panel : result.value;
  return (
    <Boundary
      resetKey={value}
      fallback={
        display === 'hide' ? null : (
          <Wrapper feature={value.feature} panelId={value.panelId}>
            <Fallback components={config.components} diagnosticId={value.diagnosticId} />
          </Wrapper>
        )
      }
      onError={(error) => {
        config.onError({
          kind: 'render_failed',
          slot,
          message: error instanceof Error ? error.message : 'panel failed to render',
          feature: value.feature,
          panelId: value.panelId,
          diagnosticId: value.diagnosticId,
          error,
        });
      }}
    >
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
    </Boundary>
  );
}

/** One validated panel's tree with its submit runtime (also used by experimental regions). */
export function PanelTree({
  panel,
  slot,
  slotContext,
  config,
  replacePanel,
  reload,
  blocks,
  regionCell,
}: {
  readonly panel: ValidPanel;
  readonly slot: string;
  readonly slotContext: JsonObject;
  readonly config: EachformConfig;
  readonly replacePanel: (panel: ValidPanel) => void;
  readonly reload: () => void;
  /** A region layout's host blocks (ADR-0031). */
  readonly blocks?: Readonly<Record<string, ReactNode>>;
  /** A region layout's feature content cells (`RenderOptions.regionCell`). */
  readonly regionCell?: (content: ReactNode) => ReactNode;
}): ReactNode {
  const changed = useServerStateChange();
  // What forms and buttons in this panel submit through: this slot, this panel, and a way to
  // show the refreshed panel the submit route answers with.
  const runtime: PanelRuntime = {
    client: config.client,
    slot,
    slotContext,
    panel,
    replacePanel,
    reload,
    changed: () => changed({ kind: 'write', feature: panel.feature }),
    onError: config.onError,
  };
  const options: RenderOptions =
    blocks || regionCell
      ? { ...config, ...(blocks ? { blocks } : {}), ...(regionCell ? { regionCell } : {}) }
      : config;
  return (
    <PanelRuntimeContext value={runtime}>
      {renderTree(
        panel.tree,
        { data: panel.data, slot: slotContext, ...(panel.now ? { now: panel.now } : {}) },
        options,
      )}
    </PanelRuntimeContext>
  );
}

function Fallback({
  components,
  diagnosticId,
}: {
  readonly components: HostComponents;
  readonly diagnosticId: string | undefined;
}): ReactNode {
  const { PanelFallback } = components;
  return diagnosticId === undefined ? (
    <PanelFallback />
  ) : (
    <PanelFallback diagnosticId={diagnosticId} />
  );
}

/** Identifiers of a (possibly invalid) panel that are well-formed enough to log. */
function identify(
  panel: unknown,
): Pick<EachformErrorEvent, 'diagnosticId' | 'feature' | 'panelId'> {
  const diagnosticId = diagnosticIdOf(panel);
  if (!isPlainObject(panel)) return diagnosticId === undefined ? {} : { diagnosticId };
  const pick = (field: string): string | undefined => {
    const value = panel[field];
    return typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : undefined;
  };
  const feature = pick('feature');
  const panelId = pick('panelId');
  return {
    ...(diagnosticId === undefined ? {} : { diagnosticId }),
    ...(feature === undefined ? {} : { feature }),
    ...(panelId === undefined ? {} : { panelId }),
  };
}

interface BoundaryProps {
  /** When this changes (a new panel or response), a failed boundary gets a fresh chance. */
  readonly resetKey: unknown;
  readonly fallback: ReactNode;
  readonly onError: (error: unknown) => void;
  readonly children: ReactNode;
}

interface BoundaryState {
  readonly failed: boolean;
  /** The `resetKey` the `failed` flag belongs to. */
  readonly resetKey: unknown;
}

/**
 * Error boundary around each panel (a render failure replaces that panel only) and around the
 * whole slot (so even a throwing host `PanelFallback` cannot break the host page).
 */
export class Boundary extends Component<BoundaryProps, BoundaryState> {
  override state: BoundaryState = { failed: false, resetKey: this.props.resetKey };

  static getDerivedStateFromProps(
    props: BoundaryProps,
    state: BoundaryState,
  ): Partial<BoundaryState> | null {
    return Object.is(props.resetKey, state.resetKey)
      ? null
      : { failed: false, resetKey: props.resetKey };
  }

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, _info: ErrorInfo): void {
    this.props.onError(error);
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}
