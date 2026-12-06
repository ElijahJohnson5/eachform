/**
 * EXPERIMENTAL (E6-x, ADR-0031 tentative): resolving a region for a server-rendered page.
 *
 * One signed `resolve-slot` call for the region (it is a slot), then exactly the slot panel
 * checks and resolution (`panels.ts`: resource allowlist, `authorize` and `resolve`, record
 * authorization, output schemas). The region is replaced only when exactly one feature with a
 * trusted layout occupies it and every panel the layout places survived those checks; anything
 * else (nothing installed, two occupants, a withheld panel, an outage, a bad context) is the
 * host's own default, rendered from the region's children. Never throws for tenant state or
 * runtime failures: the default is the host's screen, not a feature grant, so falling back to it
 * is the closed state.
 *
 * What leaves the host: the layout (names only) and the placed panels, which carry only data the
 * slot pipeline already allows for any slot. Blocks are rendered by the host page itself.
 */

import type { SlotPanel } from '@eachform/protocol';

import {
  DEFAULT_RESOURCE_TIMEOUT_MS,
  RouteError,
  resolveSlot,
  splitResolvedContext,
} from './browser-route.ts';
import { newDiagnosticId, newTraceId } from './context.ts';
import { describeError } from './logger.ts';
import type { LogFields } from './logger.ts';
import { resolvePanels } from './panels.ts';
import { placedBlocks, placedPanels } from './region-layout.ts';
import type { RegionLayout } from './region-layout.ts';
import { regionRegistry } from './region-register.ts';
import type { RegisteredRegion } from './region-register.ts';
import type { ServerState } from './server-state.ts';
import { slotDependencies } from './server-state.ts';

/** Options of `experimentalResolveRegion`. */
export interface ResolveRegionOptions {
  readonly region: string;
  /** The region context hint (e.g. `{ jobId }`); validated against the region's schema. */
  readonly context: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
}

/** Why a region shows the host default. */
export type RegionDefaultReason =
  /** No feature with a trusted layout occupies the region for this tenant. */
  | 'no_replacement'
  /** More than one does (exclusive occupancy): neither applies. */
  | 'conflict'
  /** A panel the layout places was withheld by the runtime or dropped by the host's checks. */
  | 'withheld'
  /** The runtime could not answer (down, wrong key, invalid answer). */
  | 'unavailable'
  /** The context does not match the region's schema. */
  | 'bad_context'
  /** No signed-in user. */
  | 'signed_out';

/** Result of `experimentalResolveRegion`: plain JSON, safe to pass to a client component. */
export type RegionResolution =
  | {
      readonly status: 'default';
      readonly region: string;
      readonly reason: RegionDefaultReason;
      /** For `unavailable`: quote it to support. */
      readonly diagnosticId?: string;
    }
  | {
      readonly status: 'replaced';
      readonly region: string;
      /** The occupying feature. */
      readonly feature: string;
      readonly layout: RegionLayout;
      /** The blocks the layout places, in layout order: render only these. */
      readonly blocks: readonly string[];
      /** The occupying feature's panels the layout places, served like slot panels. */
      readonly panels: readonly SlotPanel[];
    };

function lookUpRegion(state: ServerState, name: string): RegisteredRegion {
  const region = regionRegistry(state).regions.get(name);
  // A host programming error (the page names a region it never registered), not tenant state.
  if (region === undefined) throw new Error(`region ${name} is not registered`);
  return region;
}

export async function resolveRegion(
  state: ServerState,
  resolved: unknown,
  options: ResolveRegionOptions,
): Promise<RegionResolution> {
  const region = lookUpRegion(state, options.region);
  const fallback = (reason: RegionDefaultReason, diagnosticId?: string): RegionResolution => ({
    status: 'default',
    region: region.name,
    reason,
    ...(diagnosticId === undefined ? {} : { diagnosticId }),
  });
  const deps = slotDependencies(state);
  const slot = deps.slots.get(region.name);
  if (slot === undefined) throw new Error(`region ${region.name} has no slot`);
  if (resolved === null || resolved === undefined) return fallback('signed_out');
  if (slot.context.check(options.context)) return fallback('bad_context');

  const traceId = newTraceId();
  const log = (event: string, fields: LogFields): void =>
    deps.logger.info(event, { traceId, region: region.name, ...fields });
  try {
    const { trusted, host } = splitResolvedContext(resolved);
    const resolution = await resolveSlot(
      deps,
      { signal: options.signal ?? new AbortController().signal },
      slot,
      trusted,
      options.context,
      traceId,
    );
    // Occupants: features the runtime serves here that have a trusted layout.
    const served = new Set(resolution.panels.map((panel) => panel.feature));
    const occupants = [...served].filter((feature) => region.replacements.has(feature));
    const ignored = [...served].filter((feature) => !region.replacements.has(feature));
    if (ignored.length > 0) {
      log('eachform.region.ignored_features', { features: ignored.toSorted().join(' ') });
    }
    if (occupants.length === 0) return fallback('no_replacement');
    if (occupants.length > 1) {
      deps.logger.warn('eachform.region.conflict', {
        traceId,
        region: region.name,
        features: occupants.toSorted().join(' '),
      });
      return fallback('conflict');
    }
    const [feature = ''] = occupants;
    const layout = region.replacements.get(feature);
    if (layout === undefined) return fallback('no_replacement');

    const wanted = new Set(placedPanels(layout));
    const panels = await resolvePanels(
      {
        deps,
        slot,
        slotContext: options.context,
        context: trusted,
        host,
        traceId,
        resourceTimeoutMs: deps.options.resourceTimeoutMs ?? DEFAULT_RESOURCE_TIMEOUT_MS,
      },
      resolution.panels.filter((panel) => panel.feature === feature && wanted.has(panel.panelId)),
    );
    const missing = [...wanted].filter((id) => !panels.some((panel) => panel.panelId === id));
    if (missing.length > 0) {
      log('eachform.region.withheld', { feature, panels: missing.join(' ') });
      return fallback('withheld');
    }
    log('eachform.region.replaced', { feature, panels: panels.length });
    return {
      status: 'replaced',
      region: region.name,
      feature,
      layout,
      blocks: placedBlocks(layout),
      panels,
    };
  } catch (error) {
    const diagnosticId = newDiagnosticId();
    deps.logger.warn('eachform.region.unavailable', {
      traceId,
      diagnosticId,
      region: region.name,
      detail: error instanceof RouteError ? error.log : describeError(error),
    });
    return fallback('unavailable', diagnosticId);
  }
}

/**
 * The host's block elements for a resolution: only the blocks it places. Pass React elements
 * (creating one renders nothing): a server-rendered page then renders, and reads the data of,
 * only the placed blocks, never a hidden one. Empty for the default, whose blocks are the page's
 * own children.
 */
export function regionBlocks<T>(
  resolution: RegionResolution,
  elements: Readonly<Record<string, T>>,
): Record<string, T> {
  if (resolution.status !== 'replaced') return {};
  const blocks: Record<string, T> = {};
  for (const name of resolution.blocks) {
    const element = Object.hasOwn(elements, name) ? elements[name] : undefined;
    if (element !== undefined) blocks[name] = element;
  }
  return blocks;
}
