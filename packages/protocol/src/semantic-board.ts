// `board` nodes (ADR-0037): the list query a board shows, its columns and the moves a card may
// make, and the `boards` member of a served panel. Mirrors crates/protocol/src/semantic/board.rs.

import { isObject } from './semantic-json.ts';
import type { JsonObject } from './semantic-json.ts';

/** Most boards in one UI tree. */
export const MAX_BOARDS = 2;
/** Cards a board shows per column before folding the rest, when its tree sets no `columnLimit`. */
export const DEFAULT_COLUMN_LIMIT = 6;

const list = (value: unknown): unknown[] => (Array.isArray(value) ? (value as unknown[]) : []);

/**
 * One `board` node: its source is a list query (not an aggregate) of the tree; column values are
 * unique; each move goes to a column from other columns, and no two moves go to the same column.
 */
export function checkBoardNode(data: JsonObject, node: JsonObject): void {
  const id = String(node['id']);
  const sourceKey = String(node['source']);
  const source = Object.hasOwn(data, sourceKey) ? data[sourceKey] : undefined;
  const query = isObject(source) ? source['query'] : undefined;
  if (!isObject(query) || Object.hasOwn(query, 'aggregate')) {
    throw new Error(`board \`${id}\`: source \`${sourceKey}\` is not a list query of the tree`);
  }
  const columns = new Set<string>();
  for (const column of list(node['columns'])) {
    const value = isObject(column) ? String(column['value']) : '';
    if (columns.has(value)) throw new Error(`board \`${id}\`: column \`${value}\` is listed twice`);
    columns.add(value);
  }
  const targets = new Set<string>();
  for (const move of list(node['moves'])) {
    if (!isObject(move)) continue;
    const to = String(move['to']);
    if (!columns.has(to))
      throw new Error(`board \`${id}\`: a move goes to unknown column \`${to}\``);
    if (targets.has(to)) throw new Error(`board \`${id}\`: two moves go to column \`${to}\``);
    targets.add(to);
    for (const from of list(move['from'])) {
      const value = String(from);
      if (!columns.has(value)) {
        throw new Error(`board \`${id}\`: a move comes from unknown column \`${value}\``);
      }
      if (value === to) throw new Error(`board \`${id}\`: a move to \`${to}\` also comes from it`);
    }
  }
}

/** The ids of a tree's boards that declare moves, in tree order. */
export function movableBoards(root: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (!isObject(node)) return;
    if (node['type'] === 'board' && Array.isArray(node['moves'])) out.push(String(node['id']));
    for (const child of list(node['children'])) walk(child);
    for (const key of ['then', 'else', 'item']) {
      if (Object.hasOwn(node, key)) walk(node[key]);
    }
  };
  walk(root);
  return out;
}

/** A served panel's `boards` names only boards of its tree that declare moves. */
export function checkPanelBoards(panel: JsonObject, tree: unknown): void {
  const boards = panel['boards'];
  if (!isObject(boards)) return;
  const movable = new Set(movableBoards(isObject(tree) ? tree['root'] : undefined));
  for (const id of Object.keys(boards)) {
    if (!movable.has(id)) {
      throw new Error(`boards names \`${id}\`, which is not a board of the tree with moves`);
    }
  }
}
