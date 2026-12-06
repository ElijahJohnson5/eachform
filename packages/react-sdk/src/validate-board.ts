// `board` nodes (ADR-0038), mirroring the protocol's schema and `semantic-board.ts`: the browser
// renders only a board the protocol allows, over a list query of its tree, with moves between
// its own columns.

import {
  DATA_KEY_PATTERN,
  FIELD_NAME_PATTERN,
  INPUT_FIELD_PATTERN,
  LIMITS,
  PAGE_SLUG_PATTERN,
  TRIGGER_ID_PATTERN,
} from './protocol.ts';
import type { BoardColumn, BoardLink, BoardMove, BoardNode, Expression } from './protocol.ts';
import { keyValueItem, optionValue, triggerId } from './validate-actions.ts';
import { expression } from './validate-expressions.ts';
import type { NodeContext, TreeScope } from './validate-expressions.ts';
import { valueFormat } from './validate-kinds.ts';
import {
  Invalid,
  bounded,
  boundedMap,
  keys,
  messageString,
  object,
  patterned,
} from './validate-primitives.ts';
import type { PlainObject } from './validate-primitives.ts';

/** What a card's bindings read: its record, like a list item (never a form). */
const CARD: NodeContext = { inList: true, form: null };

/** At least one item: the schema's `minItems: 1` (a tuple type, like the generated types). */
function nonEmpty<T>(items: readonly T[], path: string, what: string): [T, ...T[]] {
  const [first, ...rest] = items;
  if (first === undefined) {
    throw new Invalid('missing_field', path, `a board has at least one ${what}`);
  }
  return [first, ...rest];
}

function column(value: unknown, path: string): BoardColumn {
  const raw = object(value, path, 'column');
  keys(raw, path, ['value', 'label'], []);
  return {
    value: optionValue(raw['value'], `${path}/value`),
    label: messageString(raw['label'], `${path}/label`),
  };
}

function link(value: unknown, path: string, scope: TreeScope): BoardLink {
  const raw = object(value, path, 'link');
  keys(raw, path, ['label', 'page'], ['context']);
  const label = messageString(raw['label'], `${path}/label`);
  const page = patterned(raw['page'], `${path}/page`, PAGE_SLUG_PATTERN, LIMITS.maxSlugLength);
  if (raw['context'] === undefined) return { label, page };
  const at = `${path}/context`;
  const entries = boundedMap(
    raw['context'],
    at,
    'context',
    LIMITS.maxLinkContext,
    INPUT_FIELD_PATTERN,
  );
  const context: Record<string, Expression> = {};
  for (const [field, item] of Object.entries(entries)) {
    context[field] = expression(item, `${at}/${field}`, scope, CARD);
  }
  return { label, page, context };
}

function move(value: unknown, path: string, columns: ReadonlySet<string>): BoardMove {
  const raw = object(value, path, 'move');
  keys(raw, path, ['from', 'to'], []);
  const to = optionValue(raw['to'], `${path}/to`);
  if (!columns.has(to)) throw new Invalid('bad_enum', `${path}/to`, 'a move goes to a column');
  const seen = new Set<string>();
  const items = bounded(raw['from'], `${path}/from`, 'from values', LIMITS.maxBoardMoves);
  const from = items.map((item, i) => {
    const at = `${path}/from/${i}`;
    const entry = optionValue(item, at);
    if (seen.has(entry)) throw new Invalid('duplicate_id', at, 'from values are unique');
    if (!columns.has(entry)) throw new Invalid('bad_enum', at, 'a move comes from a column');
    if (entry === to) throw new Invalid('bad_enum', at, 'a move goes to another column');
    seen.add(entry);
    return entry;
  });
  return { from: nonEmpty(from, `${path}/from`, 'from value'), to };
}

function columnLimit(value: unknown, path: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > LIMITS.maxColumnLimit
  ) {
    throw new Invalid('bad_number', path, `must be an integer from 1 to ${LIMITS.maxColumnLimit}`);
  }
  return value;
}

/** One `board` node of a page tree. */
export function boardNode(
  raw: PlainObject,
  path: string,
  scope: TreeScope,
  ctx: NodeContext,
): BoardNode {
  if (ctx.form !== null) throw new Invalid('bad_scope', path, 'boards cannot be inside forms');
  if (ctx.inList) throw new Invalid('bad_scope', path, 'boards cannot be inside list items');
  keys(
    raw,
    path,
    ['type', 'id', 'source', 'field', 'columns', 'title'],
    ['fields', 'links', 'moves', 'columnLimit'],
  );
  scope.boards += 1;
  if (scope.boards > LIMITS.maxBoards) {
    throw new Invalid('too_many_items', path, `trees have at most ${LIMITS.maxBoards} boards`);
  }
  const id = triggerId(raw['id'], `${path}/id`, scope);
  const source = patterned(raw['source'], `${path}/source`, DATA_KEY_PATTERN, LIMITS.maxIdLength);
  if (!scope.declared.has(source)) {
    throw new Invalid('undeclared_data', `${path}/source`, 'source names no data key of the tree');
  }
  if (!scope.lists.has(source)) {
    throw new Invalid('bad_bind', `${path}/source`, 'source must be a list query');
  }
  const field = patterned(raw['field'], `${path}/field`, FIELD_NAME_PATTERN, LIMITS.maxNameLength);
  const values = new Set<string>();
  const listed = bounded(raw['columns'], `${path}/columns`, 'columns', LIMITS.maxBoardColumns);
  const columns = nonEmpty(
    listed.map((item, i) => {
      const at = `${path}/columns/${i}`;
      const parsed = column(item, at);
      if (values.has(parsed.value)) {
        throw new Invalid('duplicate_id', `${at}/value`, 'column values are unique');
      }
      values.add(parsed.value);
      return parsed;
    }),
    `${path}/columns`,
    'column',
  );
  const node: BoardNode = {
    type: 'board',
    id,
    source,
    field,
    columns,
    title: expression(raw['title'], `${path}/title`, scope, CARD),
  };
  if (raw['fields'] !== undefined) {
    node.fields = bounded(raw['fields'], `${path}/fields`, 'fields', LIMITS.maxBoardFields).map(
      (item, i) => keyValueItem(item, `${path}/fields/${i}`, scope, CARD, valueFormat),
    );
  }
  if (raw['links'] !== undefined) {
    node.links = bounded(raw['links'], `${path}/links`, 'links', LIMITS.maxBoardLinks).map(
      (item, i) => link(item, `${path}/links/${i}`, scope),
    );
  }
  if (raw['moves'] !== undefined) {
    const targets = new Set<string>();
    const moves = bounded(raw['moves'], `${path}/moves`, 'moves', LIMITS.maxBoardMoves).map(
      (item, i) => {
        const parsed = move(item, `${path}/moves/${i}`, values);
        if (targets.has(parsed.to)) {
          throw new Invalid('duplicate_id', `${path}/moves/${i}/to`, 'two moves go to one column');
        }
        targets.add(parsed.to);
        return parsed;
      },
    );
    node.moves = nonEmpty(moves, `${path}/moves`, 'move');
  }
  if (raw['columnLimit'] !== undefined) {
    node.columnLimit = columnLimit(raw['columnLimit'], `${path}/columnLimit`);
  }
  return node;
}

/** A panel's `boards`: per board of its tree with moves, `{ canMove }`. */
export function panelBoards(
  value: unknown,
  path: string,
  movable: ReadonlySet<string>,
): Readonly<Record<string, { readonly canMove: boolean }>> {
  const map = boundedMap(value, path, 'boards', LIMITS.maxBoards, TRIGGER_ID_PATTERN);
  const entries = Object.entries(map);
  if (entries.length === 0) throw new Invalid('missing_field', path, 'boards names a board');
  const out: Record<string, { readonly canMove: boolean }> = {};
  for (const [id, item] of entries) {
    const at = `${path}/${id}`;
    if (!movable.has(id)) {
      throw new Invalid('undeclared_data', at, 'not a board of the tree with moves');
    }
    const raw = object(item, at, 'board access');
    keys(raw, at, ['canMove'], []);
    if (typeof raw['canMove'] !== 'boolean') {
      throw new Invalid('bad_type', `${at}/canMove`, 'must be a boolean');
    }
    out[id] = { canMove: raw['canMove'] };
  }
  return out;
}
