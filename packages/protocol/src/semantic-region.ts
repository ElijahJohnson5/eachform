// Region layouts (ADR-0031): the context-free shape of a UI tree with `hostBlock` or `columns`
// nodes. Mirrors crates/protocol/src/semantic/region.rs. What needs the contract (the region's
// blocks, `requires.components`, no forms) is `checkRegionTree` in `region-tree.ts`.

import { isObject } from './semantic-json.ts';
import type { JsonObject } from './semantic-json.ts';

/** Where a node sits, for the placement rules. */
type Parent = 'root' | 'rootStack' | 'columns' | 'other';

/** Whether `node` is a `hostBlock` or `columns` node. */
function isRegionNode(node: unknown): boolean {
  return isObject(node) && (node['type'] === 'hostBlock' || node['type'] === 'columns');
}

/** The child nodes of `node`, in document order. */
export function childNodes(node: JsonObject): unknown[] {
  const out: unknown[] = [];
  if (Array.isArray(node['children'])) out.push(...(node['children'] as unknown[]));
  for (const key of ['then', 'else', 'item']) {
    if (isObject(node[key])) out.push(node[key]);
  }
  return out;
}

/** Whether the tree rooted at `root` has a `hostBlock` or `columns` node (a region layout). */
export function isRegionLayout(root: unknown): boolean {
  if (!isObject(root)) return false;
  if (isRegionNode(root)) return true;
  return childNodes(root).some((child) => isRegionLayout(child));
}

/**
 * The placement rules of a region layout: the root is a `stack`, a `columns` node is only a
 * child of the root stack, a `hostBlock` only a child of the root stack or of such a `columns`,
 * and no block is placed twice. A tree without region nodes passes.
 */
export function checkRegionLayout(root: unknown): void {
  if (!isRegionLayout(root)) return;
  if (!isObject(root) || root['type'] !== 'stack') {
    throw new Error('the root of a region layout is a stack');
  }
  const blocks = new Set<string>();
  const visit = (node: unknown, parent: Parent): void => {
    if (!isObject(node)) return;
    const type = node['type'];
    if (type === 'columns' && parent !== 'rootStack') {
      throw new Error('a columns node is only a row of the root stack');
    }
    if (type === 'hostBlock') {
      if (parent !== 'rootStack' && parent !== 'columns') {
        throw new Error('a host block is only a row of the root stack or a cell of a columns row');
      }
      const block = String(node['block']);
      if (blocks.has(block)) throw new Error(`host block \`${block}\` is placed twice`);
      blocks.add(block);
    }
    const next: Parent = parent === 'root' ? 'rootStack' : type === 'columns' ? 'columns' : 'other';
    for (const child of childNodes(node)) visit(child, next);
  };
  visit(root, 'root');
}

/** The blocks a region layout places, in document order. */
export function placedBlocks(root: unknown): string[] {
  const out: string[] = [];
  const visit = (node: unknown): void => {
    if (!isObject(node)) return;
    if (node['type'] === 'hostBlock') out.push(String(node['block']));
    for (const child of childNodes(node)) visit(child);
  };
  visit(root);
  return out;
}
