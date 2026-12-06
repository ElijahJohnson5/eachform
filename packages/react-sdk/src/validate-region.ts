/**
 * The browser's check of a region resolution (`EachformServer.resolveRegion`, ADR-0031) before
 * anything renders. A replacement is a slot panel (`validatePanel`) whose tree is a region
 * layout: a root `stack` of rows, a row a `columns` node (1-3 cells) or one cell, a host block
 * only as a row or a cell, never twice, and only one the host supplied. Anything else is not a
 * replacement, and the region shows its default.
 */

import type { UiNode, UiTree, ValidPanel } from './protocol.ts';
import { childNodes as children } from './validate-region-shape.ts';
import { isPlainObject, validatePanel } from './validate.ts';

/** A replacement the browser checked and may render. */
export interface ValidRegion {
  readonly feature: string;
  readonly panel: ValidPanel;
  /** The blocks it places, in layout order. */
  readonly blocks: readonly string[];
}

export type RegionCheck =
  | { readonly kind: 'default'; readonly blocks: readonly string[] }
  | { readonly kind: 'replaced'; readonly region: ValidRegion }
  | { readonly kind: 'invalid'; readonly message: string };

/**
 * Problems of `tree` as a layout of a region whose host supplies `blocks`; empty when it is one.
 * Also used by Studio's region editor on the trees it builds.
 */
export function regionLayoutProblems(tree: UiTree, blocks: ReadonlySet<string>): string[] {
  const problems: string[] = [];
  const placed = new Set<string>();
  const visit = (node: UiNode, where: 'row' | 'cell' | 'inside'): void => {
    if (node.type === 'columns' && where !== 'row') {
      problems.push('a columns row sits inside another node');
    }
    if (node.type === 'hostBlock') {
      if (where === 'inside') problems.push(`block ${node.block} sits inside another node`);
      if (!blocks.has(node.block)) problems.push(`block ${node.block} is not supplied`);
      if (placed.has(node.block)) problems.push(`block ${node.block} is placed twice`);
      placed.add(node.block);
    }
    if (node.type === 'button' || node.type === 'form' || node.type === 'link') {
      problems.push('a layout shows and never writes');
    }
    const next = node.type === 'columns' ? 'cell' : 'inside';
    for (const child of children(node)) visit(child, next);
  };
  if (tree.root.type !== 'stack') return ['the root of a layout is a stack'];
  for (const row of tree.root.children) visit(row, 'row');
  return [...new Set(problems)];
}

/** The blocks `tree` places, in document order. */
export function placedBlocks(tree: UiTree): string[] {
  const out: string[] = [];
  const visit = (node: UiNode): void => {
    if (node.type === 'hostBlock') out.push(node.block);
    for (const child of children(node)) visit(child);
  };
  visit(tree.root);
  return out;
}

function stringList(value: unknown): readonly string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : null;
}

/**
 * Checks what `resolveRegion` returned for region `name`, against the blocks the host supplied.
 * The default carries the region's blocks in order; a default that lists a block the host did
 * not supply is invalid (the default screen's cards are exactly the region's blocks).
 */
export function checkRegion(
  value: unknown,
  name: string,
  supplied: ReadonlySet<string>,
): RegionCheck {
  if (!isPlainObject(value) || value['region'] !== name) {
    return { kind: 'invalid', message: `not a resolution of region ${name}` };
  }
  const blocks = stringList(value['blocks']);
  if (blocks === null) return { kind: 'invalid', message: 'blocks must be block names' };
  const missing = blocks.filter((block) => !supplied.has(block));
  if (missing.length > 0) {
    return { kind: 'invalid', message: `blocks not supplied: ${missing.join(', ')}` };
  }
  if (value['status'] === 'default') return { kind: 'default', blocks };
  if (value['status'] !== 'replaced' || typeof value['feature'] !== 'string') {
    return { kind: 'invalid', message: 'status must be default or replaced' };
  }
  const checked = validatePanel(value['panel']);
  if (!checked.ok) return { kind: 'invalid', message: `panel: ${checked.message}` };
  if (checked.value.feature !== value['feature']) {
    return { kind: 'invalid', message: 'the panel is of another feature' };
  }
  const problems = regionLayoutProblems(checked.value.tree, supplied);
  if (problems.length > 0) return { kind: 'invalid', message: problems.join('; ') };
  return {
    kind: 'replaced',
    region: {
      feature: value['feature'],
      panel: checked.value,
      blocks: placedBlocks(checked.value.tree),
    },
  };
}

/** The default layout of a region: its blocks, one per row, in order. */
export function defaultRegionTree(blocks: readonly string[]): UiTree {
  return {
    protocol: 1,
    data: {},
    root: {
      type: 'stack',
      gap: 'lg',
      children: blocks.map((block): UiNode => ({ type: 'hostBlock', block })),
    },
  };
}
