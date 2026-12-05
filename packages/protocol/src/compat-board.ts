// A board's field against its collection (ADR-0037), part of `checkTreeStorage`. Mirrors
// `check_boards` in crates/protocol/src/compat.rs.

import type { Issue } from './compat.ts';
import type { BoardNode, CollectionDefinition, UiNode, UiTree } from './generated/types.ts';

/** The tree's board nodes in document order. */
export function collectBoards(node: UiNode, out: BoardNode[] = []): BoardNode[] {
  switch (node.type) {
    case 'board':
      out.push(node);
      break;
    case 'stack':
    case 'form':
      for (const child of node.children) collectBoards(child, out);
      break;
    case 'when':
      collectBoards(node.then, out);
      if (node.else !== undefined) collectBoards(node.else, out);
      break;
    case 'list':
      collectBoards(node.item, out);
      break;
    default:
      break;
  }
  return out;
}

/**
 * Every board, in document order, at `board.<id>`: its field is a declared property
 * (`unknown_field`) of type `string` (`field_type_mismatch`), not the anchor (`anchor_field`),
 * whose `enum`/`const` allow every column value (`option_not_allowed`). A board whose source is
 * not a declared query is reported by the data checks.
 */
export function checkBoards(
  tree: UiTree,
  declared: (name: string) => CollectionDefinition | undefined,
  issues: Issue[],
): void {
  for (const board of collectBoards(tree.root)) {
    const source = Object.hasOwn(tree.data, board.source) ? tree.data[board.source] : undefined;
    if (source === undefined || !('query' in source)) continue;
    const collection = declared(source.query.collection);
    if (collection === undefined) continue;
    const at = `board.${board.id}`;
    const properties = collection.record.properties;
    const property = Object.hasOwn(properties, board.field) ? properties[board.field] : undefined;
    if (property === undefined) {
      issues.push({ code: 'unknown_field', at });
    } else if (property.type !== 'string') {
      issues.push({ code: 'field_type_mismatch', at });
    } else if (board.field === collection.access?.anchor) {
      issues.push({ code: 'anchor_field', at });
    } else if (
      !board.columns.every(
        ({ value }) =>
          (property.enum === undefined || property.enum.includes(value)) &&
          (property.const === undefined || property.const === value),
      )
    ) {
      issues.push({ code: 'option_not_allowed', at });
    }
  }
}
