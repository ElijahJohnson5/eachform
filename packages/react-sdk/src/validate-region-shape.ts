/**
 * The context-free shape of a region layout (ADR-0031), checked by `validateTree` on every tree
 * with a `hostBlock` or `columns` node: the root is a `stack`, a `columns` node is only a row of
 * the root stack, a `hostBlock` only a row or a cell of such a row, and no block is placed twice.
 * Mirrors `checkRegionLayout` of `@eachform/protocol`. A tree without region nodes passes.
 */

import type { UiNode } from './protocol.ts';
import { Invalid } from './validate-primitives.ts';

/** The child nodes of `node`, in document order. */
export function childNodes(node: UiNode): readonly UiNode[] {
  switch (node.type) {
    case 'stack':
    case 'columns':
    case 'form':
      return node.children;
    case 'when':
      return node.else === undefined ? [node.then] : [node.then, node.else];
    case 'list':
      return [node.item];
    default:
      return [];
  }
}

function hasRegionNode(node: UiNode): boolean {
  return (
    node.type === 'hostBlock' || node.type === 'columns' || childNodes(node).some(hasRegionNode)
  );
}

type Parent = 'root' | 'rootStack' | 'columns' | 'other';

/** Throws `Invalid` at the first node out of place (`path` is the root's). */
export function checkRegionShape(root: UiNode, path: string): void {
  if (!hasRegionNode(root)) return;
  if (root.type !== 'stack') {
    throw new Invalid('bad_type', path, 'the root of a region layout is a stack');
  }
  const placed = new Set<string>();
  const visit = (node: UiNode, at: string, parent: Parent): void => {
    if (node.type === 'columns' && parent !== 'rootStack') {
      throw new Invalid('bad_type', at, 'a columns node is only a row of the root stack');
    }
    if (node.type === 'hostBlock') {
      if (parent !== 'rootStack' && parent !== 'columns') {
        throw new Invalid('bad_type', at, 'a host block is only a row or a cell of a row');
      }
      if (placed.has(node.block)) throw new Invalid('bad_type', at, 'a block is placed twice');
      placed.add(node.block);
    }
    const next: Parent =
      parent === 'root' ? 'rootStack' : node.type === 'columns' ? 'columns' : 'other';
    childNodes(node).forEach((child, index) => visit(child, `${at}/${index}`, next));
  };
  visit(root, path, 'root');
}
