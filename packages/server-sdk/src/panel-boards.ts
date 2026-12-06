// Boards of a page panel (ADR-0038): the collections their moves transition, and what a served
// panel tells the browser about each board with moves.

import { collectBoards } from '@eachform/protocol';
import type { BoardNode, ResolvedPanel, SlotPanel, UiTree } from '@eachform/protocol';

import type { CheckedPanel } from './panel-checks.ts';
import type { PanelScope } from './panel-scope.ts';

/** The tree's boards that declare moves, each with the collection of its list query. */
export function movableBoards(
  tree: UiTree,
): { readonly board: BoardNode; readonly collection: string }[] {
  return collectBoards(tree.root).flatMap((board) => {
    if (board.moves === undefined) return [];
    const source = Object.hasOwn(tree.data, board.source) ? tree.data[board.source] : undefined;
    if (source === undefined || !('query' in source) || source.query.aggregate !== undefined) {
      return [];
    }
    return [{ board, collection: source.query.collection }];
  });
}

/** The board with id `id`, if the tree has one. */
export function findBoard(tree: UiTree, id: string): BoardNode | undefined {
  return collectBoards(tree.root).find((board) => board.id === id);
}

/**
 * Per board with moves, whether the actor holds a role the access class requires for
 * `transition` (any role when it lists none). The host still decides each move on the record's
 * stored anchor; this only lets the browser say, rather than find out, that it cannot.
 */
export function boardAccess(
  scope: PanelScope,
  panel: ResolvedPanel,
  checked: CheckedPanel,
): SlotPanel['boards'] {
  const boards: Record<string, { canMove: boolean }> = {};
  for (const { board, collection } of movableBoards(panel.tree)) {
    const access = checked.access.get(collection);
    const roles = access?.accessClass.roles.get('transition');
    const canMove =
      access !== undefined &&
      access.accessClass.operations.has('transition') &&
      (roles === undefined || roles.some((role) => scope.context.actor.roles.includes(role)));
    boards[board.id] = { canMove };
  }
  return Object.keys(boards).length > 0 ? boards : undefined;
}
