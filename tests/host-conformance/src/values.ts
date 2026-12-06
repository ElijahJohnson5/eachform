/**
 * The values cases (`protocol/fixtures/host-sdk/values/`): the computed-value, condition and
 * field-value functions of `@eachform/protocol/values`, which the host SDK runs on the server
 * (submit checks, record checks, list order, the request's day). Each file names its function;
 * each case holds inputs and the generated `expect`.
 */

import {
  compareFieldValues,
  evaluate,
  isCalendarDate,
  isUtcInstant,
  kindValueProblem,
  recordComparator,
  requestDay,
  storedKindProblem,
  test,
} from '@eachform/protocol/values';
import type {
  EvalScope,
  KindFieldSpec,
  OrderableRecord,
  RecordOrder,
  ReferenceChoice,
} from '@eachform/protocol/values';

type Case = Readonly<Record<string, unknown>>;

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the caller names the member's type
function member<T>(value: Case, key: string): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the case file's schema types it
  return value[key] as T;
}

/** `undefined` (a missing value) for an absent `value` member. */
function valueOf(value: Case): unknown {
  return Object.hasOwn(value, 'value') ? value['value'] : undefined;
}

/** The sign of a comparison: -1, 0 or 1. */
function sign(value: number): number {
  return value < 0 ? -1 : value > 0 ? 1 : 0;
}

/** What `@eachform/protocol/values` gives for one case of a file checking `fn`. */
export function valueResult(fn: string, value: Case): unknown {
  switch (fn) {
    case 'evaluate': {
      const scope = member<EvalScope>(value, 'scope');
      return Object.hasOwn(value, 'condition')
        ? test(member(value, 'condition'), scope)
        : evaluate(member(value, 'expression'), scope);
    }
    case 'kindValueProblem':
      return (
        kindValueProblem(
          member<KindFieldSpec>(value, 'field'),
          valueOf(value),
          member<ReferenceChoice[] | undefined>(value, 'choices') ?? [],
          member<string | undefined>(value, 'locale'),
        ) ?? null
      );
    case 'storedKindProblem':
      return storedKindProblem(member(value, 'schema'), valueOf(value)) ?? null;
    case 'order': {
      if (Object.hasOwn(value, 'records')) {
        const records = member<OrderableRecord[]>(value, 'records');
        const order = member<RecordOrder | undefined>(value, 'order');
        return records.toSorted(recordComparator(order)).map((record) => record.id);
      }
      return sign(
        compareFieldValues(
          Object.hasOwn(value, 'a') ? value['a'] : undefined,
          Object.hasOwn(value, 'b') ? value['b'] : undefined,
          member<string[] | undefined>(value, 'choices'),
        ),
      );
    }
    case 'requestDay':
      return requestDay(
        member<number>(value, 'epochMs'),
        member<string | undefined>(value, 'timeZone'),
      );
    case 'dates':
      return {
        calendarDate: isCalendarDate(valueOf(value)),
        utcInstant: isUtcInstant(valueOf(value)),
      };
    default:
      throw new TypeError(`unknown values function ${fn}`);
  }
}

/** The member a case of `fn` keeps its expectation in. */
export function expectKey(fn: string, value: Case): string {
  if (fn === 'evaluate') return Object.hasOwn(value, 'condition') ? 'holds' : 'value';
  if (fn === 'order') return Object.hasOwn(value, 'records') ? 'sorted' : 'compare';
  if (fn === 'requestDay') return 'day';
  if (fn === 'dates') return 'is';
  return 'problem';
}
