/**
 * Which fields of a form are shown and which are required (ADR-0037), computed the same way by
 * the renderer (as someone types), the live preview and the host SDK (on submit).
 *
 * A form is walked in document order. A `when` node evaluates its test with the `form.*` values
 * of the fields before it; the fields in a branch that is not shown are hidden and count as
 * empty (`null`) for everything after them. A shown field's value is whatever the caller says it
 * is (the renderer: what the control holds; the host SDK: the checked submitted value). After the
 * walk, a shown field whose `requiredWhen` holds over all the shown values is required.
 */

import { test } from './expression-eval.ts';
import type { EvalObject, EvalScope, EvalValue } from './expression-eval.ts';
import type {
  CheckboxNode,
  DateInputNode,
  DateTimeInputNode,
  MoneyInputNode,
  NumberInputNode,
  ReferenceSelectNode,
  SelectNode,
  TextAreaNode,
  TextInputNode,
  UiNode,
} from './generated/types.ts';

/** A form field node. */
export type RuleField =
  | CheckboxNode
  | TextInputNode
  | NumberInputNode
  | SelectNode
  | DateInputNode
  | DateTimeInputNode
  | MoneyInputNode
  | TextAreaNode
  | ReferenceSelectNode;

/** The result of {@link walkFormRules}. */
export interface FormRules {
  /** Names of the fields that are shown, in document order. */
  readonly shown: readonly string[];
  /** Names of the fields that are hidden (in a branch that is not shown). */
  readonly hidden: ReadonlySet<string>;
  /** Shown fields that must have a value now (their `requiredWhen` holds). */
  readonly required: ReadonlySet<string>;
  /** `form.*` as conditions and displays read it: shown fields' values, hidden ones `null`. */
  readonly values: EvalObject;
}

function asField(node: UiNode): RuleField | undefined {
  switch (node.type) {
    case 'checkbox':
    case 'input':
    case 'select':
    case 'dateInput':
    case 'dateTimeInput':
    case 'moneyInput':
    case 'textArea':
    case 'referenceSelect':
      return node;
    default:
      return undefined;
  }
}

/**
 * Walks a form's children. `base` holds `data`, `slot` and `now` (never `form`: the walk builds
 * it); `valueOf` gives a shown field's current value (`null` when empty).
 */
export function walkFormRules(
  children: readonly UiNode[],
  base: EvalScope,
  valueOf: (field: RuleField) => EvalValue,
): FormRules {
  const shown: string[] = [];
  const hidden = new Set<string>();
  const values: Record<string, EvalValue> = {};
  const fields: RuleField[] = [];
  const walk = (node: UiNode, visible: boolean): void => {
    const field = asField(node);
    if (field !== undefined) {
      if (visible) {
        shown.push(field.name);
        fields.push(field);
        values[field.name] = valueOf(field);
      } else {
        hidden.add(field.name);
        values[field.name] = null;
      }
      return;
    }
    switch (node.type) {
      case 'stack':
        for (const child of node.children) walk(child, visible);
        return;
      case 'when': {
        const holds = visible && test(node.test, { ...base, form: values });
        walk(node.then, visible && holds);
        if (node.else !== undefined) walk(node.else, visible && !holds);
        return;
      }
      default:
        // Display nodes hold no fields; lists, forms and buttons cannot be inside a form.
        return;
    }
  };
  for (const child of children) walk(child, true);
  const scope: EvalScope = { ...base, form: values };
  const required = new Set<string>();
  for (const field of fields) {
    if (field.requiredWhen !== undefined && test(field.requiredWhen, scope)) {
      required.add(field.name);
    }
  }
  return { shown, hidden, required, values };
}
