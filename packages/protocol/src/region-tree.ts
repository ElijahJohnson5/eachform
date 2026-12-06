// Replaceable regions (ADR-0031): the checks of a region layout against the region's blocks and
// the feature's manifest. Mirrors crates/protocol/src/region.rs (see its module docs).

import type { UiTree } from './generated/types.ts';
import { isObject } from './semantic-json.ts';
import { childNodes, isRegionLayout, placedBlocks } from './semantic-region.ts';

/** What a region offers: its blocks (from the contract's slot `region`). */
export interface RegionRules {
  readonly blocks: readonly string[];
}

function nodes(root: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const visit = (node: unknown): void => {
    if (!isObject(node)) return;
    out.push(node);
    for (const child of childNodes(node)) visit(child);
  };
  visit(root);
  return out;
}

/**
 * Problems of `tree` as what a feature installs into a slot: `region` is the slot's region
 * (`undefined` for an ordinary slot, whose tree must not be a layout), `components` the
 * manifest's `requires.components` (omit it to skip that check, e.g. in the browser). Empty when
 * it passes.
 */
export function regionTreeProblems(
  tree: UiTree,
  region: RegionRules | undefined,
  components?: Readonly<Record<string, unknown>>,
): string[] {
  if (region === undefined) {
    return isRegionLayout(tree.root)
      ? ['only a replaceable region takes a layout of host blocks']
      : [];
  }
  const problems: string[] = [];
  for (const block of placedBlocks(tree.root)) {
    if (!region.blocks.includes(block)) {
      problems.push(`host block \`${block}\` is not one of the region's blocks`);
    } else if (components !== undefined && !Object.hasOwn(components, block)) {
      problems.push(`host block \`${block}\` is not in requires.components`);
    }
  }
  for (const node of nodes(tree.root)) {
    switch (node['type']) {
      case 'form':
        problems.push(`form \`${String(node['id'])}\`: a region layout shows and never writes`);
        break;
      case 'button':
        problems.push(`button \`${String(node['id'])}\`: a region layout has no buttons`);
        break;
      case 'link':
        problems.push('a region layout has no links');
        break;
      case 'board':
        if (node['moves'] !== undefined) {
          problems.push(`board \`${String(node['id'])}\`: a region layout's boards are read only`);
        }
        break;
      default:
        break;
    }
  }
  return problems;
}
