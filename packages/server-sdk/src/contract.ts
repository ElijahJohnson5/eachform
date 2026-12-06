import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  PROTOCOL_VERSION,
  canonicalBytes,
  canonicalize,
  digestBytes,
  parseDocument,
} from '@eachform/protocol';
import type { ContractBundle, Digest, MenuDefinition } from '@eachform/protocol';

import type {
  RegisteredAction,
  RegisteredComponent,
  RegisteredHook,
  RegisteredMenu,
  RegisteredPageSurface,
  RegisteredResource,
  RegisteredSlot,
  RegistrationWarning,
} from './registry.ts';

/** Everything that goes into a contract bundle. Implementations and secrets are not part of it. */
export interface ContractSources {
  readonly appId: string;
  readonly environment: string;
  readonly permissions: ReadonlyMap<string, { readonly description: string }>;
  /** Actor roles described for authoring (catalog only; never in the contract). */
  readonly roles?: ReadonlyMap<string, { readonly description: string }>;
  readonly resources: ReadonlyMap<string, RegisteredResource>;
  readonly actions: ReadonlyMap<string, RegisteredAction>;
  readonly hooks: ReadonlyMap<string, RegisteredHook>;
  readonly slots: ReadonlyMap<string, RegisteredSlot>;
  readonly components: ReadonlyMap<string, RegisteredComponent>;
  /** Page surfaces; the contract's `pageSurfaces` section is omitted when there are none. */
  readonly pageSurfaces?: ReadonlyMap<string, RegisteredPageSurface>;
}

/** Result of {@link EachformServer.exportContract}. */
export interface ExportedContract {
  /** The validated `contract-bundle` document. */
  readonly bundle: ContractBundle;
  /** RFC 8785 canonical JSON text of `bundle`; `digest` is over its UTF-8 bytes. */
  readonly canonicalJson: string;
  /** `sha256:` digest of the canonical bytes. Detects change, not compatibility. */
  readonly digest: Digest;
  /** Schema conversion warnings collected at registration. */
  readonly warnings: readonly RegistrationWarning[];
}

/**
 * Schema keys are `<section>.<name>.<field>`, e.g. `resource.jobs.get.input`. The section prefix
 * keeps keys unique when a resource and a hook share a name.
 */
export function schemaKey(section: string, name: string, field: string): string {
  return `${section}.${name}.${field}`;
}

/** A menu's contract declaration (ADR-0041): entry ids, labels and reserved flags, its pages. */
function contractMenu(menu: RegisteredMenu): MenuDefinition {
  const entries = menu.entries.map((entry) => ({
    id: entry.id,
    label: entry.label,
    ...(entry.reserved ? { reserved: true as const } : {}),
  }));
  const [first, ...rest] = entries;
  if (first === undefined) throw new Error('a menu has at least one entry');
  return {
    entries: [first, ...rest],
    ...(menu.pages === undefined ? {} : { pages: menu.pages.surface }),
  };
}

/** Builds the bundle object (unvalidated). Key order is irrelevant: export canonicalizes. */
export function buildBundle(sources: ContractSources): ContractBundle {
  const schemas: Record<string, Record<string, unknown>> = {};
  const permissions: ContractBundle['permissions'] = {};
  const slots: ContractBundle['slots'] = {};
  const resources: ContractBundle['resources'] = {};
  const actions: ContractBundle['actions'] = {};
  const hooks: ContractBundle['hooks'] = {};
  const components: ContractBundle['components'] = {};

  for (const [name, permission] of sources.permissions) {
    permissions[name] = { description: permission.description };
  }
  for (const resource of sources.resources.values()) {
    const input = schemaKey('resource', resource.name, 'input');
    const output = schemaKey('resource', resource.name, 'output');
    schemas[input] = resource.input.json;
    schemas[output] = resource.output.json;
    resources[resource.name] = {
      version: resource.version,
      description: resource.description,
      input,
      output,
      permissions: [...resource.permissions],
    };
  }
  for (const action of sources.actions.values()) {
    const input = schemaKey('action', action.name, 'input');
    const output = schemaKey('action', action.name, 'output');
    schemas[input] = action.input.json;
    schemas[output] = action.output.json;
    actions[action.name] = {
      version: action.version,
      description: action.description,
      input,
      output,
      permissions: [...action.permissions],
    };
  }
  for (const hook of sources.hooks.values()) {
    const input = schemaKey('hook', hook.name, 'input');
    schemas[input] = hook.input.json;
    hooks[hook.name] = {
      version: hook.version,
      description: hook.description,
      mode: 'guard',
      input,
      failurePolicy: 'deny',
      deadlineMs: hook.deadlineMs,
    };
  }
  for (const slot of sources.slots.values()) {
    const context = schemaKey('slot', slot.name, 'context');
    schemas[context] = slot.context.json;
    const [first, ...rest] = slot.region?.blocks ?? [];
    slots[slot.name] = {
      version: slot.version,
      description: slot.description,
      context,
      permissions: [...slot.permissions],
      // A replaceable region (ADR-0031): which blocks a layout may place.
      ...(first === undefined ? {} : { region: { modes: ['replace'], blocks: [first, ...rest] } }),
      // A host menu (ADR-0041): its entries and the page surface it lists.
      ...(slot.menu === undefined ? {} : { menu: contractMenu(slot.menu) }),
    };
  }
  for (const component of sources.components.values()) {
    const props = schemaKey('component', component.name, 'props');
    schemas[props] = component.props.json;
    components[component.name] = {
      version: component.version,
      description: component.description,
      props,
    };
  }

  // Optional section, omitted when empty, so contracts without page surfaces keep their digest.
  const pageSurfaces: NonNullable<ContractBundle['pageSurfaces']> = {};
  for (const surface of sources.pageSurfaces?.values() ?? []) {
    const context = schemaKey('pageSurface', surface.name, 'context');
    schemas[context] = surface.context.json;
    pageSurfaces[surface.name] = {
      version: surface.version,
      description: surface.description,
      context,
      permissions: [...surface.permissions],
    };
  }

  return {
    protocolVersion: PROTOCOL_VERSION,
    appId: sources.appId,
    environment: sources.environment,
    schemas,
    permissions,
    slots,
    resources,
    actions,
    hooks,
    components,
    ...(Object.keys(pageSurfaces).length > 0 ? { pageSurfaces } : {}),
  };
}

/**
 * Builds, canonicalizes and validates the bundle (limits → parse → schema → semantic, exactly as
 * a receiver would).
 *
 * @throws {ProtocolError} if the bundle is invalid
 */
export function exportBundle(
  sources: ContractSources,
  warnings: readonly RegistrationWarning[],
): ExportedContract {
  const bytes = canonicalBytes(buildBundle(sources));
  const bundle = parseDocument('contract-bundle', bytes);
  return {
    bundle,
    canonicalJson: canonicalize(bundle),
    digest: digestBytes(bytes),
    warnings,
  };
}

/** Output format of {@link writeContractFile}. */
export interface WriteContractOptions {
  /**
   * `pretty` (default): 2-space indented JSON with canonical member order, for readable diffs.
   * `canonical`: the exact canonical bytes, so `sha256sum` of the file equals the digest.
   * Either way the digest is computed over the canonical form.
   */
  readonly format?: 'pretty' | 'canonical';
}

/** Result of {@link checkContractFile}. */
export interface ContractCheck {
  /** The committed file holds exactly this contract (compared as canonical JSON). */
  readonly upToDate: boolean;
  /** Digest of the current contract (what the file should contain). */
  readonly digest: string;
  /** Why the file is not up to date: `missing`, `unreadable` (not JSON) or `different`. */
  readonly problem?: 'missing' | 'unreadable' | 'different';
}

/**
 * Compares a committed contract file with `contract` as canonical JSON (RFC 8785), so
 * formatting, member order and a reformatting tool don't matter. For a CI drift check.
 */
export async function checkContractFile(
  contract: ExportedContract,
  filePath: string,
): Promise<ContractCheck> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch {
    return { upToDate: false, digest: contract.digest, problem: 'missing' };
  }
  let committed: string;
  try {
    committed = canonicalize(JSON.parse(text));
  } catch {
    return { upToDate: false, digest: contract.digest, problem: 'unreadable' };
  }
  return committed === contract.canonicalJson
    ? { upToDate: true, digest: contract.digest }
    : { upToDate: false, digest: contract.digest, problem: 'different' };
}

/**
 * Writes `contract` to `filePath`, creating parent directories. `pretty` ends with a newline;
 * `canonical` is the canonical bytes and nothing else.
 */
export async function writeContractFile(
  contract: ExportedContract,
  filePath: string,
  options: WriteContractOptions = {},
): Promise<void> {
  const text =
    options.format === 'canonical'
      ? contract.canonicalJson
      : `${JSON.stringify(JSON.parse(contract.canonicalJson), null, 2)}\n`;
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, text, 'utf8');
}
