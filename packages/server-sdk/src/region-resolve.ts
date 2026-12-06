/**
 * Resolving a replaceable region for a server-rendered page (ADR-0031).
 *
 * The tenant's layout of a region is what one installed feature serves in the region's slot (a
 * signed artifact's UI tree). One signed `resolve-slot` call, then exactly the page panel checks
 * and resolution (`panels.ts`): resources in the region's allowlist with `authorize` then
 * `resolve`, the feature's records only through the region's access classes, output schemas.
 * The host re-checks the layout itself (its blocks are the region's; nothing writes), whatever
 * the runtime says.
 *
 * Latency: when the signed installation index proves the tenant has no UI in the region, the
 * runtime is not asked at all; otherwise the call has the region's short timeout. Anything that
 * is not a clean replacement (nothing installed, a withheld panel, an outage, a slow runtime, a
 * bad context) is the host's own default: the region's blocks in order. Never throws for tenant
 * state or runtime failures: the default is the host's screen, not a feature grant, so falling
 * back to it is the closed state.
 */

import { regionTreeProblems, placedBlocks } from '@eachform/protocol';
import type { SlotPanel } from '@eachform/protocol';

import { RouteError, resolveSlot, splitResolvedContext } from './browser-route.ts';
import { newDiagnosticId, newTraceId } from './context.ts';
import { describeError } from './logger.ts';
import type { LogFields } from './logger.ts';
import { resolvePanels } from './panels.ts';
import type { RegisteredRegion, RegisteredSlot } from './registry.ts';
import { awaitWarmUp } from './runtime-client.ts';
import type { ServerState } from './server-state.ts';
import { slotDependencies } from './server-state.ts';

/** Options of `EachformServer.resolveRegion`. */
export interface ResolveRegionOptions {
  readonly region: string;
  /** The region context hint (e.g. `{ jobId }`); validated against the region's schema. */
  readonly context: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

/** Why a region shows the host default. */
export type RegionDefaultReason =
  /** No installed feature lays out the region for this tenant. */
  | 'no_replacement'
  /** More than one does (the runtime and publish refuse this): neither applies. */
  | 'conflict'
  /** The layout was withheld by the runtime or dropped by the host's checks. */
  | 'withheld'
  /** The runtime could not answer in time (down, slow, wrong key, invalid answer). */
  | 'unavailable'
  /** The context does not match the region's schema. */
  | 'bad_context'
  /** No signed-in user. */
  | 'signed_out';

/** Result of `EachformServer.resolveRegion`: plain JSON, safe to pass to a client component. */
export type RegionResolution =
  | {
      readonly status: 'default';
      readonly region: string;
      readonly reason: RegionDefaultReason;
      /** The region's blocks in the host's default order: render exactly these. */
      readonly blocks: readonly string[];
      /** For `unavailable`: quote it to support. */
      readonly diagnosticId?: string;
    }
  | {
      readonly status: 'replaced';
      readonly region: string;
      /** The feature whose layout this is. */
      readonly feature: string;
      /** The layout, served like a slot panel (its tree places blocks with `hostBlock`). */
      readonly panel: SlotPanel;
      /** The blocks the layout places, in layout order: render only these. */
      readonly blocks: readonly string[];
    };

function lookUpRegion(
  state: ServerState,
  name: string,
): { slot: RegisteredSlot; region: RegisteredRegion } {
  const slot = state.slots.get(name);
  // A host programming error (the page names a region it never registered), not tenant state.
  if (slot?.region === undefined) throw new Error(`region ${name} is not registered`);
  return { slot, region: slot.region };
}

export async function resolveRegion(
  state: ServerState,
  resolved: unknown,
  options: ResolveRegionOptions,
): Promise<RegionResolution> {
  const { slot, region } = lookUpRegion(state, options.region);
  const fallback = (reason: RegionDefaultReason, diagnosticId?: string): RegionResolution => ({
    status: 'default',
    region: slot.name,
    reason,
    blocks: region.blocks,
    ...(diagnosticId === undefined ? {} : { diagnosticId }),
  });
  const deps = slotDependencies(state);
  if (resolved === null || resolved === undefined) return fallback('signed_out');
  if (slot.context.check(options.context)) return fallback('bad_context');

  const traceId = newTraceId();
  const log = (event: string, fields: LogFields): void =>
    deps.logger.info(event, { traceId, region: slot.name, ...fields });
  try {
    const { trusted, host } = splitResolvedContext(resolved);
    if (state.installationIndex?.provesNoPanel(trusted.tenantId, slot.name) === true) {
      return fallback('no_replacement');
    }
    // One-time client setup is not the region's latency budget; the runtime call is.
    await awaitWarmUp(deps.pendingWarmUp?.(), options.signal);
    const timeout = AbortSignal.timeout(region.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const resolution = await resolveSlot(deps, { signal }, slot, trusted, options.context, traceId);
    const features = [...new Set(resolution.panels.map((panel) => panel.feature))];
    if (features.length === 0) return fallback('no_replacement');
    if (features.length > 1 || resolution.panels.length > 1) {
      deps.logger.warn('eachform.region.conflict', {
        traceId,
        region: slot.name,
        features: features.toSorted().join(' '),
      });
      return fallback('conflict');
    }
    const [feature = ''] = features;
    const panels = await resolvePanels(
      {
        deps,
        slot,
        slotContext: options.context,
        context: trusted,
        host,
        traceId,
        resourceTimeoutMs: region.timeoutMs,
        page: region.surface,
      },
      resolution.panels,
    );
    const [panel] = panels;
    if (panel === undefined) {
      log('eachform.region.withheld', { feature });
      return fallback('withheld');
    }
    const problems = regionTreeProblems(panel.tree, { blocks: region.blocks });
    if (problems.length > 0) {
      deps.logger.warn('eachform.region.refused', {
        traceId,
        region: slot.name,
        feature,
        detail: problems.join('; '),
      });
      return fallback('withheld');
    }
    log('eachform.region.replaced', { feature });
    return {
      status: 'replaced',
      region: slot.name,
      feature,
      panel,
      blocks: placedBlocks(panel.tree.root),
    };
  } catch (error) {
    const diagnosticId = newDiagnosticId();
    deps.logger.warn('eachform.region.unavailable', {
      traceId,
      diagnosticId,
      region: slot.name,
      detail: error instanceof RouteError ? error.log : describeError(error),
    });
    return fallback('unavailable', diagnosticId);
  }
}

/**
 * The host's block elements for a resolution: only the blocks it shows. Pass React elements
 * (creating one renders nothing): a server-rendered page then renders, and reads the data of,
 * only the shown blocks, never a hidden one.
 */
export function regionBlocks<T>(
  resolution: RegionResolution,
  elements: Readonly<Record<string, T>>,
): Record<string, T> {
  const blocks: Record<string, T> = {};
  for (const name of resolution.blocks) {
    const element = Object.hasOwn(elements, name) ? elements[name] : undefined;
    if (element !== undefined) blocks[name] = element;
  }
  return blocks;
}
