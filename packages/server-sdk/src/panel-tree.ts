// Walking validated UI trees and evaluating their expressions.

import { isKindField } from '@eachform/protocol';
import type {
  ButtonNode,
  CheckboxNode,
  FormNode,
  KindFieldNode,
  NumberInputNode,
  SelectNode,
  TextInputNode,
  UiNode,
} from '@eachform/protocol';

import { toJsonData } from './json-data.ts';
import type { JsonValue } from './json-data.ts';

/** A form field node. */
export type FieldNode = CheckboxNode | TextInputNode | NumberInputNode | SelectNode | KindFieldNode;

/** The child nodes of a node, in document order. */
function childNodes(node: UiNode): readonly UiNode[] {
  switch (node.type) {
    case 'stack':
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

/** Visits every node of a (validated) tree depth-first. */
export function walkTree(root: UiNode, visit: (node: UiNode) => void): void {
  const go = (node: UiNode): void => {
    visit(node);
    for (const child of childNodes(node)) go(child);
  };
  go(root);
}

/** The form with `id` in a validated tree. */
export function findForm(root: UiNode, id: string): FormNode | undefined {
  let found: FormNode | undefined;
  walkTree(root, (node) => {
    if (found === undefined && node.type === 'form' && node.id === id) found = node;
  });
  return found;
}

/** The button with `id` in a validated tree. */
export function findButton(root: UiNode, id: string): ButtonNode | undefined {
  let found: ButtonNode | undefined;
  walkTree(root, (node) => {
    if (found === undefined && node.type === 'button' && node.id === id) found = node;
  });
  return found;
}

/** The field nodes of a form, in document order. */
export function formFields(form: FormNode): FieldNode[] {
  const fields: FieldNode[] = [];
  walkTree(form, (node) => {
    if (
      node.type === 'checkbox' ||
      node.type === 'input' ||
      node.type === 'select' ||
      isKindField(node)
    ) {
      fields.push(node);
    }
  });
  return fields;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Evaluates a literal or `{ bind: 'root.a.b' }` against `sources` (`slot`, `data`, `form`): own
 * members only, a missing value is `null`, as the renderer does.
 */
export function evaluate(
  expression: unknown,
  sources: Readonly<Record<string, unknown>>,
): JsonValue {
  if (!isRecord(expression)) {
    return typeof expression === 'string' ||
      typeof expression === 'number' ||
      typeof expression === 'boolean'
      ? expression
      : null;
  }
  const path: unknown = isRecord(expression) ? expression['bind'] : undefined;
  if (typeof path !== 'string') return null;
  const [root = '', ...segments] = path.split('.');
  let current: unknown = Object.hasOwn(sources, root) ? sources[root] : undefined;
  for (const segment of segments) {
    if (!isRecord(current) || !Object.hasOwn(current, segment)) {
      return null;
    }
    current = current[segment];
  }
  try {
    return current === undefined ? null : toJsonData(current);
  } catch {
    return null;
  }
}
