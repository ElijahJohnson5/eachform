/**
 * EXPERIMENTAL (E6-x, ADR-0031 tentative): registering host blocks and replaceable regions.
 *
 * - A **block** is a contract component (`componentName`, e.g. `jobChecklist`) whose props are
 *   exactly the context of the regions that offer it. The host renders it with its own data and
 *   permission checks; a layout only names it.
 * - A **region** is a slot (the runtime serves installations into it like any slot, with the same
 *   allowlists and record authorization) plus the blocks a replacement may arrange and, for the
 *   experiment, the trusted replacement layouts by occupying feature id. The layouts stand in for
 *   what a signed artifact will carry in E6-p.
 *
 * Region metadata (`modes`, `blocks`, `replacements`) is SDK-side only: the contract exports the
 * region as a slot and the blocks as components, nothing more.
 */

import { canonicalBytes } from '@eachform/protocol';

import { EachformConfigError } from './errors.ts';
import { BLOCK_NAME, REGION_LIMITS, SLUG, checkRegionLayout } from './region-layout.ts';
import type { RegionLayout } from './region-layout.ts';
import type { SlotOptions } from './registry.ts';
import { compileSchema } from './schema.ts';
import type { SchemaSource } from './schema.ts';
import { registerComponent } from './server-registration.ts';
import type { ServerState } from './server-state.ts';
import { registerSlot } from './server-surfaces.ts';

/** Options of `experimentalBlock`. */
export interface BlockOptions {
  readonly version: string;
  readonly description: string;
  /**
   * The block's props: must be the same JSON Schema as the context of every region offering it.
   * The block gets that context (re-resolved by the host), never props from a layout.
   */
  readonly props: SchemaSource;
}

/** The only region mode of the experiment: a replacement takes the whole region. */
export type RegionMode = 'replace';

/** Options of `experimentalRegion`: a slot's options plus the region's own. */
export interface RegionOptions<C extends SchemaSource, THost = undefined> extends SlotOptions<
  C,
  THost
> {
  /** Exactly `['replace']`. */
  readonly modes: readonly RegionMode[];
  /** Registered blocks (`experimentalBlock`) a replacement may arrange, at most 16. */
  readonly blocks: readonly string[];
  /**
   * Trusted replacement layouts by the feature id that occupies the region. Applied only while
   * the runtime serves that feature in this region for the tenant (its installation), so the
   * installation lifecycle (install, disable, rollback) decides who gets it. Stand-in for the
   * layout a signed artifact will carry (E6-p).
   */
  readonly replacements?: Readonly<Record<string, RegionLayout>>;
}

/** A registered region (SDK-side). */
export interface RegisteredRegion {
  readonly name: string;
  readonly blocks: ReadonlySet<string>;
  readonly replacements: ReadonlyMap<string, RegionLayout>;
}

interface RegionRegistry {
  readonly blocks: Set<string>;
  readonly regions: Map<string, RegisteredRegion>;
}

const registries = new WeakMap<ServerState, RegionRegistry>();

/** The experiment's registry of a server, created on first use. */
export function regionRegistry(state: ServerState): RegionRegistry {
  let registry = registries.get(state);
  if (registry === undefined) {
    registry = { blocks: new Set(), regions: new Map() };
    registries.set(state, registry);
  }
  return registry;
}

/** `experimentalBlock`: a contract component the host renders for a region. */
export function registerBlock(state: ServerState, name: string, options: BlockOptions): void {
  if (!BLOCK_NAME.test(name)) {
    throw new EachformConfigError(
      `block ${name}: a block name is a component name (letters and digits, starting lower-case)`,
    );
  }
  registerComponent(state, name, {
    version: options.version,
    description: options.description,
    props: options.props,
  });
  regionRegistry(state).blocks.add(name);
}

function sameJson(a: unknown, b: unknown): boolean {
  return Buffer.from(canonicalBytes(a)).equals(Buffer.from(canonicalBytes(b)));
}

/** The region's blocks, checked: registered blocks whose props are the region's context. */
function regionBlocks(
  state: ServerState,
  label: string,
  blocks: readonly string[],
  context: SchemaSource,
): Set<string> {
  if (blocks.length === 0 || blocks.length > REGION_LIMITS.maxBlocks) {
    throw new EachformConfigError(`${label}: blocks must list 1-${REGION_LIMITS.maxBlocks} blocks`);
  }
  const contextJson = compileSchema(context, 'input', `${label} context`).json;
  const known = regionRegistry(state).blocks;
  const checked = new Set<string>();
  for (const block of blocks) {
    if (checked.has(block))
      throw new EachformConfigError(`${label}: block ${block} is listed twice`);
    const component = state.components.get(block);
    if (!known.has(block) || component === undefined) {
      throw new EachformConfigError(
        `${label}: block ${block} is not registered (experimentalBlock)`,
      );
    }
    if (!sameJson(component.props.json, contextJson)) {
      throw new EachformConfigError(
        `${label}: block ${block} must take exactly the region's context as its props`,
      );
    }
    checked.add(block);
  }
  return checked;
}

/** `experimentalRegion`: the slot, then the region's blocks and trusted layouts. */
export function registerRegion<C extends SchemaSource, THost>(
  state: ServerState,
  name: string,
  options: RegionOptions<C, THost>,
): void {
  const label = `region ${name}`;
  const registry = regionRegistry(state);
  if (registry.regions.has(name)) throw new EachformConfigError(`${label} is already registered`);
  if (options.modes.length !== 1 || options.modes[0] !== 'replace') {
    throw new EachformConfigError(`${label}: modes must be ['replace'] (the only mode so far)`);
  }
  const blocks = regionBlocks(state, label, options.blocks, options.context);
  const replacements = new Map<string, RegionLayout>();
  for (const [feature, layout] of Object.entries(options.replacements ?? {})) {
    if (feature.length > 64 || !SLUG.test(feature)) {
      throw new EachformConfigError(`${label}: replacement key ${feature} is not a feature id`);
    }
    const problems = checkRegionLayout(layout, blocks);
    if (problems.length > 0) {
      throw new EachformConfigError(
        `${label}: replacement ${feature} is invalid: ${problems.join('; ')}`,
      );
    }
    replacements.set(feature, layout);
  }
  const { modes: _modes, blocks: _blocks, replacements: _replacements, ...slot } = options;
  registerSlot(state, name, slot);
  registry.regions.set(name, { name, blocks, replacements });
}
