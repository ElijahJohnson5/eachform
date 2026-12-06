// Semantic checks of UI trees and feature records, and the limits they enforce; mirrors
// crates/protocol/src/semantic/tree.rs.

import { canonicalBytes, canonicalize } from './canonical.ts';
import { KIND_FIELD_TYPES } from './field-kinds.ts';
import { MAX_BOARDS, checkBoardNode } from './semantic-board.ts';
import { has, isObject, object } from './semantic-json.ts';
import type { JsonObject } from './semantic-json.ts';
import { checkMenuTreeShape } from './semantic-menu.ts';
import { messageFields } from './semantic-pages.ts';
import { checkRegionLayout } from './semantic-region.ts';
import { checkAggregates, checkSummaryNode } from './semantic-summary.ts';
import { checkFormSteps } from './sequence.ts';

/** Most nodes in one UI tree. */
export const MAX_UI_TREE_NODES = 200;
/** Deepest node in a UI tree; the root is depth 1. */
export const MAX_UI_TREE_DEPTH = 12;
/** Deepest condition nesting in a `when` test; the test itself is depth 1. */
export const MAX_CONDITION_DEPTH = 4;
/** Deepest computation nesting in one expression; the outermost computation is depth 1. */
export const MAX_COMPUTATION_DEPTH = 6;
/** Largest canonical (RFC 8785) size of a UI tree embedded in a slot resolution or response. */
export const MAX_UI_TREE_BYTES: number = 16 * 1024;
/** Most record sources and queries (together) in one UI tree. */
export const MAX_RECORD_SOURCES = 4;
/** A query's `limit` when its tree sets none. */
export const DEFAULT_QUERY_LIMIT = 20;
/** Most forms in one UI tree. */
export const MAX_FORMS = 4;
/** Most fields in one form. */
export const MAX_FORM_FIELDS = 32;
/** Most buttons in one UI tree. */
export const MAX_BUTTONS = 16;
/** Most list elements a renderer renders (the rest are not shown). */
export const MAX_LIST_ITEMS = 100;
/** Largest canonical (RFC 8785) size of a record body (the largest `maxRecordBytes`). */
export const MAX_RECORD_BODY_BYTES: number = 64 * 1024;

export const NODE_CHILDREN = ['then', 'else'] as const;

export const list = (value: unknown): unknown[] =>
  Array.isArray(value) ? (value as unknown[]) : [];

export function bindPath(expression: unknown): string | undefined {
  if (!isObject(expression)) return undefined;
  const path = expression['bind'];
  return typeof path === 'string' ? path : undefined;
}

/** The fields of the form being walked. */
interface FormScope {
  readonly id: string;
  readonly fields: Set<string>;
  /** `form.<field>` reads that may name any field of the form (checked when it ends). */
  readonly reads: Set<string>;
}

/**
 * Which `form.<field>` reads an expression may make (ADR-0037): none (outside forms, links), only
 * fields before it (a `when` test inside a form) or any field of the form (displayed values,
 * key-value `when`, `requiredWhen`).
 */
type FormReads = 'none' | 'before' | 'any';

/** The operands of a computation (a non-binding object expression). */
function computationOperands(expression: JsonObject): unknown[] {
  return Object.values(expression).flatMap((operand) =>
    Array.isArray(operand) ? (operand as unknown[]) : [operand],
  );
}

class TreeWalk {
  count = 0;
  forms = 0;
  buttons = 0;
  boards = 0;
  readonly triggers = new Set<string>();
  form: FormScope | undefined = undefined;
  inListItem = false;
  /** Aggregate measures (`<key>.<measure>`) a summary node already shows. */
  readonly summaries = new Set<string>();

  readonly data: JsonObject;

  constructor(data: JsonObject) {
    this.data = data;
  }

  /**
   * A `data.<key>` binding names a declared key; `item.*` appears only inside list items;
   * `form.<field>` only inside a form, as `reads` allows; computations nest at most
   * {@link MAX_COMPUTATION_DEPTH} deep.
   */
  checkExpression(expression: unknown, reads: FormReads = 'any', depth = 0): void {
    if (isObject(expression) && !Object.hasOwn(expression, 'bind')) {
      if (depth + 1 > MAX_COMPUTATION_DEPTH) {
        throw new Error(`computation nesting exceeds ${MAX_COMPUTATION_DEPTH}`);
      }
      for (const operand of computationOperands(expression)) {
        this.checkExpression(operand, reads, depth + 1);
      }
      return;
    }
    const path = bindPath(expression);
    if (path === undefined) return;
    const [root, key] = path.split('.');
    if (root === 'data' && !has(this.data, key)) {
      throw new Error(`binding \`${path}\` names undeclared data key \`${String(key)}\``);
    }
    if (root === 'item' && !this.inListItem) {
      throw new Error(`binding \`${path}\` is outside a list item`);
    }
    if (root === 'form') this.checkFormRead(path, String(key), reads);
  }

  /** A `form.<field>` read in an expression (ADR-0037). */
  checkFormRead(path: string, field: string, reads: FormReads): void {
    const form = this.form;
    if (form === undefined || reads === 'none') {
      throw new Error(`binding \`${path}\` is outside a form's fields and displays`);
    }
    if (reads === 'any') {
      form.reads.add(field);
    } else if (!form.fields.has(field)) {
      throw new Error(
        `a \`when\` test in form \`${form.id}\` binds \`${path}\`, which is not a field before it`,
      );
    }
  }

  checkCondition(condition: unknown, depth: number, reads: FormReads): void {
    if (depth > MAX_CONDITION_DEPTH) {
      throw new Error(`condition nesting exceeds ${MAX_CONDITION_DEPTH}`);
    }
    if (!isObject(condition)) return;
    for (const [operator, operand] of Object.entries(condition)) {
      if (operator === 'not') {
        this.checkCondition(operand, depth + 1, reads);
      } else if (operator === 'all' || operator === 'any') {
        for (const item of list(operand)) this.checkCondition(item, depth + 1, reads);
      } else if (operator === 'truthy') {
        this.checkExpression(operand, reads);
      } else {
        for (const item of list(operand)) this.checkExpression(item, reads);
      }
    }
  }

  addTrigger(id: unknown): void {
    const key = String(id);
    if (this.triggers.has(key)) {
      throw new Error(`form, button or board id \`${key}\` is used twice`);
    }
    this.triggers.add(key);
  }

  visit(node: unknown, depth: number): void {
    this.count += 1;
    if (this.count > MAX_UI_TREE_NODES) throw new Error(`more than ${MAX_UI_TREE_NODES} nodes`);
    if (depth > MAX_UI_TREE_DEPTH) throw new Error(`node depth exceeds ${MAX_UI_TREE_DEPTH}`);
    if (!isObject(node)) return;
    this.checkExpression(node['value']);
    for (const item of list(node['items'])) {
      if (!isObject(item)) continue;
      this.checkExpression(item['value']);
      if (Object.hasOwn(item, 'when')) {
        this.checkCondition(item['when'], 1, this.form === undefined ? 'none' : 'any');
      }
      const format = item['format'];
      const options = isObject(format) ? format['options'] : undefined;
      if (isObject(options)) this.checkExpression(options['items']);
    }
    const options = node['options'];
    if (isObject(options)) this.checkExpression(options['items']);
    const type = node['type'];
    if (type === 'when') {
      this.checkCondition(node['test'], 1, this.form === undefined ? 'none' : 'before');
    } else if (type === 'form') {
      this.visitForm(node, depth);
      return;
    } else if (
      type === 'checkbox' ||
      type === 'input' ||
      type === 'select' ||
      (typeof type === 'string' && KIND_FIELD_TYPES.has(type))
    ) {
      this.visitField(node);
    } else if (type === 'list') {
      if (this.inListItem) throw new Error('lists cannot nest');
      this.checkExpression(node['items']);
      this.inListItem = true;
      this.visit(node['item'], depth + 1);
      this.inListItem = false;
      return;
    } else if (type === 'summary') {
      if (this.form !== undefined || this.inListItem) {
        throw new Error('a summary cannot be inside a form or a list item');
      }
      checkSummaryNode(this.data, node, this.summaries);
    } else if (type === 'board') {
      this.visitBoard(node);
      return;
    } else if (type === 'link') {
      const context = node['context'];
      for (const value of Object.values(isObject(context) ? context : {})) {
        this.checkExpression(value, 'none');
      }
    } else if (type === 'button') {
      if (this.form !== undefined) throw new Error('a button cannot be inside a form');
      if (this.inListItem) throw new Error('a button cannot be inside a list item');
      this.buttons += 1;
      if (this.buttons > MAX_BUTTONS) throw new Error(`more than ${MAX_BUTTONS} buttons`);
      this.addTrigger(node['id']);
      const input = node['input'];
      for (const value of Object.values(isObject(input) ? input : {})) {
        this.checkExpression(value, 'none');
      }
    }
    for (const child of list(node['children'])) this.visit(child, depth + 1);
    for (const field of NODE_CHILDREN) {
      if (Object.hasOwn(node, field)) this.visit(node[field], depth + 1);
    }
  }

  /** A board (ADR-0038): its cards read their record as `item.*`, like a list item. */
  visitBoard(node: JsonObject): void {
    if (this.form !== undefined || this.inListItem) {
      throw new Error('a board cannot be inside a form or a list item');
    }
    this.boards += 1;
    if (this.boards > MAX_BOARDS) throw new Error(`more than ${MAX_BOARDS} boards`);
    this.addTrigger(node['id']);
    checkBoardNode(this.data, node);
    this.inListItem = true;
    this.checkExpression(node['title'], 'none');
    for (const item of list(node['fields'])) {
      if (!isObject(item)) continue;
      this.checkExpression(item['value'], 'none');
      const format = item['format'];
      const options = isObject(format) ? format['options'] : undefined;
      if (isObject(options)) this.checkExpression(options['items'], 'none');
    }
    for (const link of list(node['links'])) {
      const context = isObject(link) ? link['context'] : undefined;
      for (const value of Object.values(isObject(context) ? context : {})) {
        this.checkExpression(value, 'none');
      }
    }
    this.inListItem = false;
  }

  visitForm(node: JsonObject, depth: number): void {
    if (this.form !== undefined) throw new Error('forms cannot nest');
    if (this.inListItem) throw new Error('a form cannot be inside a list item');
    this.forms += 1;
    if (this.forms > MAX_FORMS) throw new Error(`more than ${MAX_FORMS} forms`);
    const id = String(node['id']);
    this.addTrigger(id);
    const scope: FormScope = { id, fields: new Set(), reads: new Set() };
    this.form = scope;
    for (const child of list(node['children'])) this.visit(child, depth + 1);
    this.form = undefined;
    for (const field of scope.reads) {
      if (!scope.fields.has(field)) {
        throw new Error(`form \`${id}\` binds \`form.${field}\`, which is not one of its fields`);
      }
    }
    const submit = isObject(node['submit']) ? node['submit'] : {};
    if (Object.hasOwn(submit, 'saveRecord') && Object.hasOwn(submit, 'createRecord')) {
      throw new Error(`form \`${id}\` both saves and creates a record`);
    }
    const create = submit['createRecord'];
    const set = isObject(create) && isObject(create['set']) ? create['set'] : {};
    for (const field of Object.keys(set)) {
      if (scope.fields.has(field)) {
        throw new Error(`form \`${id}\` sets \`${field}\`, which is also one of its fields`);
      }
    }
    if (Object.hasOwn(submit, 'saveRecord')) {
      const target = canonicalize(submit['saveRecord']);
      const matches = Object.values(this.data).some(
        (source) =>
          isObject(source) &&
          Object.hasOwn(source, 'record') &&
          canonicalize(source['record']) === target,
      );
      if (!matches) {
        throw new Error(
          `form \`${id}\` saves a record that is not one of the tree's record sources`,
        );
      }
    }
    const action = submit['thenAction'];
    const input = isObject(action) && isObject(action['input']) ? action['input'] : {};
    for (const value of Object.values(input)) this.checkFormBinding(scope, value);
    if (Object.hasOwn(submit, 'steps')) {
      checkFormSteps(this.data, scope, submit, (value) => this.checkFormBinding(scope, value));
    }
    // Where a save leads (ADR-0039): its context like a link's, its message's `{field}`s fields
    // of this form.
    const done = node['done'];
    if (isObject(done)) {
      const context = done['context'];
      for (const value of Object.values(isObject(context) ? context : {})) {
        this.checkExpression(value, 'none');
      }
      const message = typeof done['message'] === 'string' ? done['message'] : '';
      const unknown = messageFields(message).find((field) => !scope.fields.has(field));
      if (unknown !== undefined) {
        throw new Error(
          `form \`${id}\` says \`{${unknown}}\` after a save, which is not one of its fields`,
        );
      }
    }
  }

  /** A `form.<field>` binding names a field of the form being checked. */
  checkFormBinding(scope: FormScope, value: unknown): void {
    const path = bindPath(value);
    if (path?.startsWith('form.') === true && !scope.fields.has(path.slice('form.'.length))) {
      throw new Error(`form \`${scope.id}\` binds \`${path}\`, which is not one of its fields`);
    }
  }

  visitField(node: JsonObject): void {
    const name = String(node['name']);
    if (this.inListItem) throw new Error(`field \`${name}\` cannot be inside a list item`);
    const form = this.form;
    if (form === undefined) throw new Error(`field \`${name}\` is outside a form`);
    if (form.fields.has(name))
      throw new Error(`form \`${form.id}\` has two fields named \`${name}\``);
    form.fields.add(name);
    if (form.fields.size > MAX_FORM_FIELDS) {
      throw new Error(`form \`${form.id}\` has more than ${MAX_FORM_FIELDS} fields`);
    }
    if (Object.hasOwn(node, 'requiredWhen')) this.checkCondition(node['requiredWhen'], 1, 'any');
    if (node['type'] === 'select') {
      const values = new Set<unknown>();
      for (const option of list(node['options'])) {
        const value = isObject(option) ? option['value'] : undefined;
        if (values.has(value)) throw new Error(`select \`${name}\` repeats an option value`);
        values.add(value);
      }
      const initial = node['value'];
      if (typeof initial === 'string' && !values.has(initial)) {
        throw new Error(`select \`${name}\` starts with a value that is not an option`);
      }
    }
    const { min, max } = node;
    if (typeof min === 'number' && typeof max === 'number' && min > max) {
      throw new Error(`input \`${name}\` has min > max`);
    }
  }
}

/**
 * Checks a schema-valid `ui-tree`: node count and depth, condition depth, data keys, record
 * sources, forms, fields, lists and buttons (see the schema's description).
 */
export function checkUiTree(tree: unknown): void {
  const data = object(tree, 'data');
  const records = Object.values(data).filter(
    (source) =>
      isObject(source) && (Object.hasOwn(source, 'record') || Object.hasOwn(source, 'query')),
  );
  if (records.length > MAX_RECORD_SOURCES) {
    throw new Error(`more than ${MAX_RECORD_SOURCES} record sources and queries`);
  }
  checkAggregates(data);
  new TreeWalk(data).visit(isObject(tree) ? tree['root'] : undefined, 1);
  checkRegionLayout(isObject(tree) ? tree['root'] : undefined);
  checkMenuTreeShape(tree);
}

/**
 * Checks a schema-valid `feature-record`: `updatedAt` is not before `createdAt` (the fixed
 * timestamp format orders like its text) and the body is at most 64 KiB in canonical form.
 */
export function checkFeatureRecord(record: unknown): void {
  const created = isObject(record) ? String(record['createdAt']) : '';
  const updated = isObject(record) ? String(record['updatedAt']) : '';
  if (updated < created) throw new Error('updatedAt is before createdAt');
  const body = isObject(record) ? record['body'] : null;
  if (canonicalBytes(body).length > MAX_RECORD_BODY_BYTES) {
    throw new Error(`the record body is larger than ${MAX_RECORD_BODY_BYTES} bytes`);
  }
}
