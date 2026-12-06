/**
 * Renders a **validated** UI tree through the host component mapping. Every value that reaches a
 * host component is a string produced by the value formatter, passed as a text child or a plain
 * string prop: nothing from the tree becomes markup, a URL, a style or an event handler. Event
 * handlers on forms, fields and buttons are the SDK's own (`forms.tsx`).
 */

import { Fragment, use } from 'react';
import type { ReactNode } from 'react';

import { BoardView } from './board-view.tsx';
import type { HostComponents, KeyValueItemProps } from './components.tsx';
import { evaluate, test, toScalar } from './expressions.ts';
import type { Scalar, Scope } from './expressions.ts';
import { FormContext } from './form-fields.tsx';
import { ActionButton, Field, FormView } from './forms.tsx';
import { humanizeEnum } from './humanize.ts';
import { PageLink } from './page-routes.tsx';
import { LIMITS } from './protocol.ts';
import type { Expression, KeyValueItem, UiNode, UiTree } from './protocol.ts';
import { summaryProps } from './summary-props.ts';
import { formatKind } from './value-format.ts';
import type { EntityHref } from './value-format.ts';

export type { EntityHref } from './value-format.ts';

/** Where a value is displayed, so a formatter can, e.g., show a placeholder in key-value rows. */
export type ValueSlot = 'text' | 'badge' | 'keyValue';

/**
 * Turns an evaluated value into display text. Must return a plain string. Objects and arrays
 * arrive as `null`, so a formatter never sees (or stringifies) structured data.
 */
export type ValueFormatter = (value: Scalar, slot: ValueSlot) => string;

/**
 * The protocol's default display (`protocol/README.md`, "UI trees"): strings as they are, numbers
 * and booleans in their RFC 8785 text form (`Number.prototype.toString`: `1500`, `0.5`,
 * `1e+21`; `true`, `false`), and `null`, objects and arrays (including missing data) as nothing.
 * A key-value row with no value keeps its label and shows an empty value. Override it on the
 * provider for locale formatting or placeholders.
 */
export const defaultFormatValue: ValueFormatter = (value) => (value === null ? '' : String(value));

export interface RenderOptions {
  readonly components: HostComponents;
  readonly formatValue: ValueFormatter;
  /** Host URLs of referenced entities (provider `entityHref`). */
  readonly entityHref?: EntityHref;
  /**
   * A region layout's host blocks (ADR-0031): the host's own elements, by block name. Only a
   * region passes them; a `hostBlock` without one renders nothing.
   */
  readonly blocks?: Readonly<Record<string, ReactNode>>;
  /**
   * A region layout's feature content cells (ADR-0031): wraps each row or cell that is not a host
   * block (e.g. in the host's panel card), so the feature's content sits beside the host's cards
   * looking like one. Only a region passes it.
   */
  readonly regionCell?: (content: ReactNode) => ReactNode;
}

/** Leaves the host's layout alone: the cell marker has no box of its own. */
const CELL_STYLE = { display: 'contents' } as const;

/**
 * A region row or cell: a host block as it is, feature content through `regionCell`. Each cell
 * is marked `data-region-cell` (`block:<name>`, or `content` for the feature's own), for host
 * styles and tests; the marker takes no space.
 */
function regionPart(node: UiNode, scope: Scope, options: RenderOptions): ReactNode {
  const rendered = renderNode(node, scope, options);
  if (node.type === 'columns') return rendered;
  const block = node.type === 'hostBlock';
  return (
    <div data-region-cell={block ? `block:${node.block}` : 'content'} style={CELL_STYLE}>
      {block || !options.regionCell ? rendered : options.regionCell(rendered)}
    </div>
  );
}

/** Calls the formatter and guarantees a string even if a host formatter misbehaves. */
function display(options: RenderOptions, value: Scalar, slot: ValueSlot): string {
  const text: unknown = options.formatValue(value, slot);
  return typeof text === 'string' ? text : '';
}

/** One key-value row: a `format`ted value (ADR-0035) by the SDK, any other by the formatter. */
function keyValueRow(item: KeyValueItem, scope: Scope, options: RenderOptions): KeyValueItemProps {
  if (item.format === undefined) {
    return {
      label: item.label,
      value: display(options, toScalar(evaluate(item.value, scope)), 'keyValue'),
    };
  }
  return {
    label: item.label,
    ...formatKind(evaluate(item.value, scope), item.format, scope, options.entityHref),
  };
}

/**
 * A list item that is a stack ending in links, split into its content and those links (the
 * row's actions); `null` for any other item.
 */
function rowParts(
  item: UiNode,
): { readonly content: UiNode; readonly links: readonly UiNode[] } | null {
  if (item.type !== 'stack') return null;
  const first = item.children.findLastIndex((child) => !isRowLink(child)) + 1;
  const links = item.children.slice(first);
  const rest = item.children.slice(0, first);
  if (links.length === 0 || rest.length === 0) return null;
  const content: UiNode = rest.length === 1 && rest[0] ? rest[0] : { ...item, children: rest };
  return { content, links };
}

/**
 * A link, or a link shown only for some rows (ADR-0039: a create or edit link hidden where the
 * host would refuse the write): either is one of a row's actions.
 */
function isRowLink(node: UiNode): boolean {
  return (
    node.type === 'link' ||
    (node.type === 'when' && node.else === undefined && node.then.type === 'link')
  );
}

/**
 * A link's context: only scalar values travel into the host's URL builder; null and structured
 * values are left out, so a missing binding simply omits that context entry.
 */
function linkContext(
  entries: Readonly<Record<string, Expression | undefined>> | undefined,
  scope: Scope,
): Record<string, string | number | boolean> {
  const context: Record<string, string | number | boolean> = {};
  for (const [name, expression] of Object.entries(entries ?? {})) {
    if (expression === undefined) continue;
    const value = evaluate(expression, scope);
    if (
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value))
    ) {
      context[name] = value;
    }
  }
  return context;
}

/** Key-value rows whose `when` holds (ADR-0037); rows without one always show. */
function shownRows(items: readonly KeyValueItem[], scope: Scope): KeyValueItem[] {
  return items.filter((item) => item.when === undefined || test(item.when, scope));
}

/**
 * A form's children, drawn with the form's current values as `form.*` (ADR-0037): computed
 * values update and `when` branches open and close as the person types.
 */
function FormChildren({
  nodes,
  scope,
  options,
}: {
  readonly nodes: readonly UiNode[];
  readonly scope: Scope;
  readonly options: RenderOptions;
}): ReactNode {
  const state = use(FormContext);
  // Inside FormView, always; `{}` keeps a form drawn outside one (never) without values.
  const live: Scope = { ...scope, form: state?.rules.values ?? {} };
  return nodes.map((child, index) => renderNode(child, live, options, index));
}

function renderLinks(links: readonly UiNode[], scope: Scope, options: RenderOptions): ReactNode {
  return links.map((link, index) => renderNode(link, scope, options, index));
}

/** Renders one node. */
function renderNode(node: UiNode, scope: Scope, options: RenderOptions, key?: number): ReactNode {
  const { components } = options;
  const { Stack, Text, Badge, Alert, KeyValue, List, ListItem, Link } = components;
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
          {display(options, toScalar(evaluate(node.value, scope)), 'text')}
        </Text>
      );
    case 'badge': {
      // A status reads in words for every host (`in_progress` reads "In progress"); the value
      // itself goes along for hosts that style a status by it.
      const value = toScalar(evaluate(node.value, scope));
      return (
        <Badge
          key={key}
          tone={node.tone ?? 'neutral'}
          {...(typeof value === 'string' ? { value } : {})}
        >
          {humanizeEnum(display(options, value, 'badge'))}
        </Badge>
      );
    }
    case 'alert':
      // Title and body are plain `message` strings fixed by the feature, rendered as they are.
      return node.title === undefined ? (
        <Alert key={key} tone={node.tone}>
          {node.body}
        </Alert>
      ) : (
        <Alert key={key} tone={node.tone} title={node.title}>
          {node.body}
        </Alert>
      );
    case 'keyValue': {
      const rows = shownRows(node.items, scope);
      // A list whose rows are all hidden is left out, not drawn empty.
      if (rows.length === 0) return null;
      return <KeyValue key={key} items={rows.map((item) => keyValueRow(item, scope, options))} />;
    }
    case 'when': {
      const holds = test(node.test, scope);
      if (scope.form !== undefined) {
        // Inside a form, branches open and close as the form is filled in (ADR-0037).
        const { Reveal } = components;
        return (
          <Fragment key={key}>
            <Reveal shown={holds}>{renderNode(node.then, scope, options)}</Reveal>
            {node.else === undefined ? null : (
              <Reveal shown={!holds}>{renderNode(node.else, scope, options)}</Reveal>
            )}
          </Fragment>
        );
      }
      const branch = holds ? node.then : node.else;
      return branch === undefined ? null : renderNode(branch, scope, options, key);
    }
    case 'list': {
      // Anything but an array renders as an empty list; long arrays are cut at the limit.
      const value = evaluate(node.items, scope);
      const items = Array.isArray(value) ? value.slice(0, LIMITS.maxListItems) : [];
      // An item's trailing links are the row's actions (`ListItemProps.actions`), so a row can
      // show them at its end rather than as one more line under its fields.
      const row = rowParts(node.item);
      return (
        <List key={key} count={items.length}>
          {items.map((item, index) =>
            row ? (
              // Items have no identity beyond their position in the bound array.
              // oxlint-disable-next-line react/no-array-index-key
              <ListItem key={index} actions={renderLinks(row.links, { ...scope, item }, options)}>
                {renderNode(row.content, { ...scope, item }, options)}
              </ListItem>
            ) : (
              // oxlint-disable-next-line react/no-array-index-key
              <ListItem key={index}>{renderNode(node.item, { ...scope, item }, options)}</ListItem>
            ),
          )}
        </List>
      );
    }
    case 'form':
      return (
        <FormView key={key} form={node} scope={scope} components={components}>
          <FormChildren nodes={node.children} scope={scope} options={options} />
        </FormView>
      );
    case 'checkbox':
    case 'input':
    case 'select':
    case 'dateInput':
    case 'dateTimeInput':
    case 'moneyInput':
    case 'textArea':
    case 'referenceSelect':
      return <Field key={key} field={node} components={components} scope={scope} />;
    case 'button':
      return <ActionButton key={key} button={node} components={components} />;
    case 'link':
      return (
        <PageLink key={key} Link={Link} slug={node.page} context={linkContext(node.context, scope)}>
          {node.label}
        </PageLink>
      );
    case 'board':
      return (
        <BoardView
          key={key}
          board={node}
          scope={scope}
          components={components}
          card={(item) => {
            const card = { ...scope, item };
            return {
              title: display(options, toScalar(evaluate(node.title, card)), 'text'),
              fields: (node.fields ?? []).map((field) => keyValueRow(field, card, options)),
              links:
                node.links === undefined
                  ? null
                  : node.links.map((link, index) => (
                      <PageLink
                        // Links have no identity beyond their position in the tree.
                        // oxlint-disable-next-line react/no-array-index-key
                        key={index}
                        Link={Link}
                        slug={link.page}
                        context={linkContext(link.context, card)}
                      >
                        {link.label}
                      </PageLink>
                    )),
            };
          }}
        />
      );
    case 'summary': {
      // Numbers and labels only: the host component gets them as numbers and plain strings.
      const { Summary } = components;
      const value = Object.hasOwn(scope.data, node.source) ? scope.data[node.source] : undefined;
      const props = summaryProps(node, value, (link) => {
        const context: Record<string, string | number | boolean> = {};
        for (const [name, literal] of Object.entries(link.context ?? {})) {
          if (literal !== undefined) context[name] = literal;
        }
        return (
          <PageLink Link={Link} slug={link.page} context={context}>
            {link.label}
          </PageLink>
        );
      });
      return <Summary key={key} {...props} />;
    }
    case 'hostBlock':
      return (
        <Fragment key={key}>
          {options.blocks && Object.hasOwn(options.blocks, node.block)
            ? options.blocks[node.block]
            : null}
        </Fragment>
      );
    case 'columns': {
      const { Columns } = components;
      return (
        <Columns key={key} cells={node.children.length}>
          {node.children.map((child, index) => (
            // Cells have no identity beyond their position in an immutable tree.
            // oxlint-disable-next-line react/no-array-index-key
            <Fragment key={index}>{regionPart(child, scope, options)}</Fragment>
          ))}
        </Columns>
      );
    }
    default:
      // Unreachable for validated trees; render nothing rather than guess.
      return null;
  }
}

/** Renders a tree that `validateTree` accepted. Never call this with unvalidated input. */
export function renderTree(tree: UiTree, scope: Scope, options: RenderOptions): ReactNode {
  const { root } = tree;
  if (options.regionCell === undefined || root.type !== 'stack') {
    return renderNode(root, scope, options);
  }
  // A region layout: the root stack's children are its rows.
  const { Stack } = options.components;
  return (
    <Stack gap={root.gap ?? 'md'}>
      {root.children.map((row, index) => (
        // Rows have no identity beyond their position in an immutable tree.
        // oxlint-disable-next-line react/no-array-index-key
        <Fragment key={index}>{regionPart(row, scope, options)}</Fragment>
      ))}
    </Stack>
  );
}
