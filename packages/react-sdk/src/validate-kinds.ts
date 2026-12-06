// The field kind nodes, key-value formats and query order of ADR-0035, validated like the rest
// of the tree (`validate-tree.ts`): closed objects, schema patterns and bounds, declared data.

import {
  CURRENCY_CODE_PATTERN,
  DATA_BIND_PATH_PATTERN,
  ENTITY_NAME_PATTERN,
  KIND_LIMITS,
  LIMITS,
  OPTION_MEMBER_PATTERN,
} from './protocol.ts';
import type { KindFieldNode, QueryOrder, ReferenceOptions, ValueFormat } from './protocol.ts';
import { fieldName, fieldValue, finiteNumber } from './validate-actions.ts';
import { bindPath, requiredWhen } from './validate-expressions.ts';
import type { NodeContext, TreeScope } from './validate-expressions.ts';
import {
  Invalid,
  codePointLength,
  enumValue,
  keys,
  messageString,
  object,
  patterned,
} from './validate-primitives.ts';
import type { PlainObject } from './validate-primitives.ts';

/** Node types of the field kinds. */
export const KIND_NODE_TYPES = [
  'dateInput',
  'dateTimeInput',
  'moneyInput',
  'textArea',
  'referenceSelect',
] as const;

type KindNodeType = (typeof KIND_NODE_TYPES)[number];

/** Integer minor units within the protocol's safe integers. */
function minorUnits(value: unknown, path: string): number {
  const number = finiteNumber(value, path);
  if (!Number.isSafeInteger(number)) {
    throw new Invalid('bad_number', path, 'amounts are whole minor units');
  }
  return number;
}

function entityName(value: unknown, path: string): string {
  return patterned(value, path, ENTITY_NAME_PATTERN, KIND_LIMITS.maxEntityNameLength);
}

/** `{ items: { bind: 'data.…' }, value, label }`, the data key declared by the tree. */
function referenceOptions(value: unknown, path: string, scope: TreeScope): ReferenceOptions {
  const raw = object(value, path, 'options');
  keys(raw, path, ['items', 'value', 'label'], []);
  const at = `${path}/items`;
  const bind = bindPath(object(raw['items'], at, 'items'), at, DATA_BIND_PATH_PATTERN);
  const key = bind.split('.')[1];
  if (key === undefined || !scope.declared.has(key)) {
    throw new Invalid('undeclared_data', `${at}/bind`, 'binding names an undeclared data key');
  }
  const member = (name: 'value' | 'label'): string =>
    patterned(raw[name], `${path}/${name}`, OPTION_MEMBER_PATTERN, KIND_LIMITS.maxEntityNameLength);
  return { items: { bind }, value: member('value'), label: member('label') };
}

/** Most values a choice field has (the storage schema's `enum` limit). */
const MAX_CHOICE_LABELS = 64;
const MAX_CHOICE_VALUE = 500;

/** A choice format's labels: 1-64 values (any text up to 500 characters), each a message. */
function choiceLabels(value: unknown, path: string): Readonly<Record<string, string>> {
  const raw = object(value, path, 'labels');
  const entries = Object.entries(raw);
  if (entries.length === 0 || entries.length > MAX_CHOICE_LABELS) {
    throw new Invalid('too_many_items', path, `1 to ${MAX_CHOICE_LABELS} labels`);
  }
  return Object.fromEntries(
    entries.map(([choice, label]) => {
      // The value may be hostile text: report the map, not the value.
      if (choice === '' || codePointLength(choice) > MAX_CHOICE_VALUE) {
        throw new Invalid('bad_string', path, 'invalid choice value');
      }
      return [choice, messageString(label, path)];
    }),
  );
}

/** A key-value item's `format`. */
export function valueFormat(value: unknown, path: string, scope: TreeScope): ValueFormat {
  const raw = object(value, path, 'format');
  const kind = enumValue(raw['kind'], `${path}/kind`, [
    'date',
    'dateTime',
    'longText',
    'money',
    'reference',
    'choice',
  ] as const);
  switch (kind) {
    case 'choice':
      keys(raw, path, ['kind', 'labels'], []);
      return { kind, labels: choiceLabels(raw['labels'], `${path}/labels`) };
    case 'money':
      keys(raw, path, ['kind', 'currency'], []);
      return {
        kind,
        currency: patterned(raw['currency'], `${path}/currency`, CURRENCY_CODE_PATTERN, 3),
      };
    case 'reference':
      keys(raw, path, ['kind', 'entity', 'options'], []);
      return {
        kind,
        entity: entityName(raw['entity'], `${path}/entity`),
        options: referenceOptions(raw['options'], `${path}/options`, scope),
      };
    default:
      keys(raw, path, ['kind'], []);
      return { kind };
  }
}

/** A record query's `orderBy`. */
export function queryOrder(value: unknown, path: string, fieldPattern: RegExp): QueryOrder {
  const raw = object(value, path, 'orderBy');
  keys(raw, path, ['field'], ['direction']);
  const field = patterned(raw['field'], `${path}/field`, fieldPattern, LIMITS.maxNameLength);
  return raw['direction'] === undefined
    ? { field }
    : {
        field,
        direction: enumValue(raw['direction'], `${path}/direction`, ['asc', 'desc'] as const),
      };
}

/** One field kind node. */
export function kindNode(
  type: KindNodeType,
  raw: PlainObject,
  path: string,
  scope: TreeScope,
  ctx: NodeContext,
): KindFieldNode {
  const textValue = (at: string): ReturnType<typeof fieldValue<string>> =>
    fieldValue(raw, at, scope, messageString);
  // The field's name is registered first, so a requiredWhen may read the field itself.
  const rule = (at: string): ReturnType<typeof requiredWhen> => requiredWhen(raw, at, scope, ctx);
  switch (type) {
    case 'dateInput':
    case 'dateTimeInput': {
      keys(raw, path, ['type', 'name', 'label'], ['value', 'requiredWhen']);
      const name = fieldName(raw, path, ctx);
      const label = messageString(raw['label'], `${path}/label`);
      return { type, name, label, ...textValue(path), ...rule(path) };
    }
    case 'textArea': {
      keys(raw, path, ['type', 'name', 'label'], ['maxLength', 'value', 'requiredWhen']);
      const name = fieldName(raw, path, ctx);
      const label = messageString(raw['label'], `${path}/label`);
      const maxLength = raw['maxLength'];
      if (maxLength === undefined) return { type, name, label, ...textValue(path), ...rule(path) };
      if (
        typeof maxLength !== 'number' ||
        !Number.isInteger(maxLength) ||
        maxLength < 1 ||
        maxLength > KIND_LIMITS.maxTextAreaLength
      ) {
        throw new Invalid(
          'bad_number',
          `${path}/maxLength`,
          `maxLength is an integer from 1 to ${KIND_LIMITS.maxTextAreaLength}`,
        );
      }
      return { type, name, label, maxLength, ...textValue(path), ...rule(path) };
    }
    case 'moneyInput': {
      keys(
        raw,
        path,
        ['type', 'name', 'label', 'currency'],
        ['min', 'max', 'value', 'requiredWhen'],
      );
      const name = fieldName(raw, path, ctx);
      const label = messageString(raw['label'], `${path}/label`);
      const currency = patterned(raw['currency'], `${path}/currency`, CURRENCY_CODE_PATTERN, 3);
      const min = raw['min'] === undefined ? undefined : minorUnits(raw['min'], `${path}/min`);
      const max = raw['max'] === undefined ? undefined : minorUnits(raw['max'], `${path}/max`);
      if (min !== undefined && max !== undefined && min > max) {
        throw new Invalid('bad_number', `${path}/min`, 'min must not exceed max');
      }
      return {
        type,
        name,
        label,
        currency,
        ...(min === undefined ? {} : { min }),
        ...(max === undefined ? {} : { max }),
        ...fieldValue(raw, path, scope, minorUnits),
        ...rule(path),
      };
    }
    default: {
      keys(raw, path, ['type', 'name', 'label', 'entity', 'options'], ['value', 'requiredWhen']);
      const name = fieldName(raw, path, ctx);
      const label = messageString(raw['label'], `${path}/label`);
      const entity = entityName(raw['entity'], `${path}/entity`);
      const options = referenceOptions(raw['options'], `${path}/options`, scope);
      return { type, name, label, entity, options, ...textValue(path), ...rule(path) };
    }
  }
}
