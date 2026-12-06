/**
 * Changelog lines of `replaceRegion` (ADR-0031), in the words a tenant administrator uses for
 * their own screen: "Rearranged the job page: checklist first, equipment beside it, summary
 * hidden", "Gave the job page its usual layout back". The names are the catalog's labels of the
 * region and its blocks and the titles of the feature's views; only what differs from the app's
 * usual layout (the region's blocks, one per row, in order) is said.
 */

import type { FeaturePlan, PlanRegion } from '@eachform/protocol';

import type { ReplaceRegionOp } from './types.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The catalog label of capability `id`, else `fallback`. */
function labelOf(catalog: unknown, id: string, fallback: string): string {
  const capabilities = isRecord(catalog) ? catalog['capabilities'] : undefined;
  const capability = isRecord(capabilities) ? capabilities[id] : undefined;
  const label = isRecord(capability) ? capability['label'] : undefined;
  return typeof label === 'string' && label !== '' ? label : fallback;
}

const lowerFirst = (text: string): string =>
  /^[A-Z][a-z]/.test(text) ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;

/** The region's usual blocks, in order (from the contract). */
function usualBlocks(contract: unknown, region: string): string[] {
  const slots = isRecord(contract) ? contract['slots'] : undefined;
  const slot = isRecord(slots) ? slots[region] : undefined;
  const declared = isRecord(slot) ? slot['region'] : undefined;
  const blocks = isRecord(declared) ? declared['blocks'] : undefined;
  return Array.isArray(blocks) ? blocks.filter((b): b is string => typeof b === 'string') : [];
}

/** What a layout says about `region`, after the colon; empty when it is the usual layout. */
export function arrangementWords(
  region: string,
  definition: PlanRegion,
  catalog: unknown,
  contract: unknown,
): string[] {
  const usual = usualBlocks(contract, region);
  const block = (name: string): string => lowerFirst(labelOf(catalog, `component:${name}`, name));
  const view = (id: string): string => {
    const found = definition.views?.find((v) => v.id === id);
    return found?.title === undefined ? 'your list' : lowerFirst(found.title);
  };
  const parts: string[] = [];
  const shown = new Set<string>();
  // The cell before this one, and whether the last phrase was about it (then it is "it").
  let previous: string | undefined;
  let previousSaid = false;
  let lastUsual = -1;
  const say = (phrase: string): void => {
    parts.push(phrase);
    previousSaid = true;
  };
  definition.layout.forEach((row, r) => {
    row.cells.forEach((cell, c) => {
      const isBlock = 'block' in cell;
      const name = isBlock ? block(cell.block) : view(cell.view);
      const index = isBlock ? usual.indexOf(cell.block) : -1;
      const said = previousSaid;
      previousSaid = false;
      if (isBlock) shown.add(cell.block);
      if (r === 0 && c === 0) {
        if (!isBlock || cell.block !== usual[0]) say(`${name} first`);
      } else if (c > 0) {
        say(`${name} beside ${said ? 'it' : (previous ?? 'it')}`);
      } else if (!isBlock) {
        say(`${name} below ${said ? 'it' : (previous ?? 'the rest')}`);
      } else if (index < lastUsual) {
        say(`${name} after ${said ? 'it' : (previous ?? 'the rest')}`);
      }
      if (index > lastUsual) lastUsual = index;
      previous = name;
    });
  });
  for (const name of usual) if (!shown.has(name)) parts.push(`${block(name)} hidden`);
  return parts;
}

/** Lines of `replaceRegion`, applied to `before`. */
export function regionLines(
  op: ReplaceRegionOp,
  before: FeaturePlan,
  catalog: unknown,
  contract: unknown,
): string[] {
  const label = lowerFirst(labelOf(catalog, `slot:${op.region}`, op.region));
  if (op.definition === null) return [`Gave ${label} its usual layout back`];
  const parts = arrangementWords(op.region, op.definition, catalog, contract);
  if (parts.length === 0) {
    return before.regions?.[op.region] === undefined
      ? [`Kept ${label} as the app shows it`]
      : [`Gave ${label} its usual layout back`];
  }
  return [`Rearranged ${label}: ${parts.join(', ')}`];
}
