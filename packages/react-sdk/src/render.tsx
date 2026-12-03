/**
 * Renders a **validated** UI tree through the host component mapping. Every value that reaches a
 * host component is a string produced by the value formatter, passed as a text child or a plain
 * string prop: nothing from the tree becomes markup, a URL, a style or an event handler.
 */

import type { ReactNode } from 'react';

import type { HostComponents } from './components.tsx';
import { evaluate, test } from './expressions.ts';
import type { Scalar, Scope } from './expressions.ts';
import type { UiNode, UiTree } from './wire-draft.ts';

/** Where a value is displayed, so a formatter can, e.g., show a placeholder in key-value rows. */
export type ValueSlot = 'text' | 'badge' | 'alertTitle' | 'alertBody' | 'keyValue';

/** Turns an evaluated scalar into display text. Must return a plain string. */
export type ValueFormatter = (value: Scalar, slot: ValueSlot) => string;

/**
 * Default formatting: strings as-is, numbers with `String()` (no locale, so server and client
 * agree), booleans as "Yes"/"No", and `null` (including missing data) as empty text, or "—" in
 * key-value rows so the row still reads as "no value".
 */
export const defaultFormatValue: ValueFormatter = (value, slot) => {
  if (value === null) return slot === 'keyValue' ? '—' : '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  return String(value);
};

export interface RenderOptions {
  readonly components: HostComponents;
  readonly formatValue: ValueFormatter;
}

/** Calls the formatter and guarantees a string even if a host formatter misbehaves. */
function display(options: RenderOptions, value: Scalar, slot: ValueSlot): string {
  const text: unknown = options.formatValue(value, slot);
  return typeof text === 'string' ? text : '';
}

function renderNode(node: UiNode, scope: Scope, options: RenderOptions, key?: number): ReactNode {
  const { Stack, Text, Badge, Alert, KeyValue } = options.components;
  switch (node.type) {
    case 'stack':
      return (
        <Stack key={key} gap={node.gap ?? 'md'}>
          {node.children.map((child, index) => renderNode(child, scope, options, index))}
        </Stack>
      );
    case 'text':
      return (
        <Text key={key} tone={node.tone ?? 'default'}>
          {display(options, evaluate(node.value, scope), 'text')}
        </Text>
      );
    case 'badge':
      return (
        <Badge key={key} tone={node.tone ?? 'neutral'}>
          {display(options, evaluate(node.value, scope), 'badge')}
        </Badge>
      );
    case 'alert': {
      const body = display(options, evaluate(node.body, scope), 'alertBody');
      return node.title === undefined ? (
        <Alert key={key} tone={node.tone}>
          {body}
        </Alert>
      ) : (
        <Alert
          key={key}
          tone={node.tone}
          title={display(options, evaluate(node.title, scope), 'alertTitle')}
        >
          {body}
        </Alert>
      );
    }
    case 'keyValue':
      return (
        <KeyValue
          key={key}
          items={node.items.map((item) => ({
            label: item.label,
            value: display(options, evaluate(item.value, scope), 'keyValue'),
          }))}
        />
      );
    case 'when': {
      const branch = test(node.test, scope) ? node.then : node.else;
      return branch === undefined ? null : renderNode(branch, scope, options, key);
    }
    default:
      // Unreachable for validated trees; render nothing rather than guess.
      return null;
  }
}

/** Renders a tree that `validateTree` accepted. Never call this with unvalidated input. */
export function renderTree(tree: UiTree, scope: Scope, options: RenderOptions): ReactNode {
  return renderNode(tree.root, scope, options);
}
