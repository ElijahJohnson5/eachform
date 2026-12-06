/**
 * Host blocks and replaceable regions (ADR-0031).
 *
 * - A **block** is a contract component (`componentName`, e.g. `jobChecklist`) whose props are
 *   exactly the context of the regions that offer it. The host renders it with its own data and
 *   permission checks; a layout only names it.
 * - A **region** is a slot the contract marks `region: { modes: ['replace'], blocks }`. What one
 *   installed feature puts in it is that tenant's layout of the region: a UI tree that arranges
 *   the blocks (`hostBlock`, `columns`) and may add read-only content of the feature's own
 *   records, read through the region's access classes like a page's. Layouts come only from
 *   signed artifacts; there is no host code per tenant.
 *
 * Hiding a block is presentation only: the default screen's blocks are exactly the region's
 * `blocks`, and a layout that leaves one out only stops showing it. Never use a region to keep
 * data from someone; the host's own checks decide what each block shows.
 */

import { canonicalBytes } from '@eachform/protocol';
import type { RecordOperation } from '@eachform/protocol';

import { EachformConfigError } from './errors.ts';
import type {
  AccessClassOptions,
  ComponentOptions,
  RegisteredPageSurface,
  RegisteredRegion,
  RegisteredSlot,
  SlotOptions,
} from './registry.ts';
import { compileSchema } from './schema.ts';
import type { SchemaSource } from './schema.ts';
import { componentLabel, registerComponent } from './server-registration.ts';
import type { ServerState } from './server-state.ts';
import { registerSlot } from './server-surfaces.ts';
import { contextProperties, registerAccessClasses } from './server-validation.ts';

/** A block's name: a contract component name. */
const BLOCK_NAME = /^[a-z][A-Za-z0-9]{0,63}$/;
/** Most blocks a region offers (the contract's bound). */
const MAX_BLOCKS = 16;
/** Operations a region's access classes may allow: a region shows and never writes. */
const REGION_OPERATIONS: ReadonlySet<RecordOperation> = new Set(['list', 'read']);
/** Default wait for the runtime before a region shows its default, in ms. */
export const DEFAULT_REGION_TIMEOUT_MS = 450;

/** Options of `EachformServer.block`. */
export interface BlockOptions extends ComponentOptions {
  /** Short name people read in Studio and the Console (e.g. `Inspection`). */
  readonly label: string;
  /**
   * The block's props: the same JSON Schema as the context of every region offering it. The
   * block gets that context (re-resolved by the host), never props from a layout.
   */
  readonly props: SchemaSource;
}

/** The only region mode: a layout takes the whole region. */
export type RegionMode = 'replace';

/** Options of `EachformServer.region`: a slot's options plus the region's own. */
export interface RegionOptions<C extends SchemaSource, THost = undefined> extends Omit<
  SlotOptions<C, THost>,
  'actions' | 'records'
> {
  /** Short name people read (e.g. `The job page`). */
  readonly label: string;
  /** Default `['replace']`, the only mode. */
  readonly modes?: readonly RegionMode[];
  /**
   * The registered blocks (`EachformServer.block`) a layout may place, 1-16, in the order the
   * host's default screen shows them.
   */
  readonly blocks: readonly string[];
  /**
   * Access classes (as on a page surface) through which a layout reads the feature's own
   * records; `list` and `read` only. Default none: layouts show blocks and resource data only.
   */
  readonly accessClasses?: Readonly<Record<string, AccessClassOptions<THost>>>;
  /**
   * How long a render waits for the runtime before showing the default, in ms (100-5 000).
   * Default 450: a region is on the critical path of a host page.
   */
  readonly timeoutMs?: number;
}

/** `EachformServer.block`. */
export function registerBlock(state: ServerState, name: string, options: BlockOptions): void {
  if (!BLOCK_NAME.test(name)) {
    throw new EachformConfigError(
      `block ${name}: a block name is a component name (letters and digits, starting lower-case)`,
    );
  }
  componentLabel(`block ${name}`, options.label);
  if (options.label === undefined) {
    throw new EachformConfigError(`block ${name}: label is required (people read it)`);
  }
  registerComponent(state, name, options);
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
): string[] {
  if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > MAX_BLOCKS) {
    throw new EachformConfigError(`${label}: blocks must list 1-${MAX_BLOCKS} blocks`);
  }
  const contextJson = compileSchema(context, 'input', `${label} context`).json;
  const checked: string[] = [];
  for (const block of blocks) {
    if (checked.includes(block)) {
      throw new EachformConfigError(`${label}: block ${block} is listed twice`);
    }
    const component = state.components.get(block);
    if (component?.label === undefined) {
      throw new EachformConfigError(`${label}: block ${block} is not registered (block())`);
    }
    if (!sameJson(component.props.json, contextJson)) {
      throw new EachformConfigError(
        `${label}: block ${block} must take exactly the region's context as its props`,
      );
    }
    checked.push(block);
  }
  return checked;
}

function regionTimeout(label: string, value: number | undefined): number {
  if (value === undefined) return DEFAULT_REGION_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 100 || value > 5000) {
    throw new EachformConfigError(`${label}: timeoutMs must be an integer from 100 to 5000`);
  }
  return value;
}

/** `EachformServer.region`: the slot with its region. */
export function registerRegion<C extends SchemaSource, THost>(
  state: ServerState,
  name: string,
  options: RegionOptions<C, THost>,
): void {
  const label = `region ${name}`;
  const modes = options.modes ?? ['replace'];
  if (modes.length !== 1 || modes[0] !== 'replace') {
    throw new EachformConfigError(`${label}: modes must be ['replace'] (the only mode)`);
  }
  componentLabel(label, options.label);
  const blocks = regionBlocks(state, label, options.blocks, options.context);
  const timeoutMs = regionTimeout(label, options.timeoutMs);
  const contextFields = contextProperties(compileSchema(options.context, 'input', label).json);
  const accessClasses = registerAccessClasses(
    label,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- THost only types host code
    options.accessClasses as Readonly<Record<string, AccessClassOptions<unknown>>> | undefined,
    contextFields,
  );
  for (const accessClass of accessClasses.values()) {
    for (const operation of accessClass.operations) {
      if (!REGION_OPERATIONS.has(operation)) {
        throw new EachformConfigError(
          `${label}: access class ${accessClass.name} allows ${operation}; a region only lists and reads`,
        );
      }
    }
  }
  const {
    label: regionLabel,
    modes: _modes,
    blocks: _blocks,
    accessClasses: _accessClasses,
    timeoutMs: _timeoutMs,
    ...slot
  } = options;
  registerSlot(state, name, slot, (registered: RegisteredSlot): { region: RegisteredRegion } => {
    const surface: RegisteredPageSurface = {
      name,
      version: registered.version,
      description: registered.description,
      context: registered.context,
      permissions: registered.permissions,
      recordContext: undefined,
      accessClasses,
      slot: registered,
      navigation: undefined,
      // A region is part of a host page the host already authorized; never a page of its own.
      authorize: () => false,
    };
    return { region: { blocks, label: regionLabel, surface, timeoutMs } };
  });
}
