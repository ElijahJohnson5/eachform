// `then` is the wire name of a `when` node's branch; these objects are never awaited.
/* oxlint-disable unicorn/no-thenable */
import { describe, expect, it } from 'vitest';

import {
  DIAGNOSTIC_ID,
  JOB_REQUEST,
  exampleTree,
  nestedConditions,
  nestedStacks,
  panel,
  treeWith,
} from './test-fixtures.ts';
import { validatePanel, validateSlotResponse, validateTree } from './validate.ts';
import type { ValidationCode } from './validate.ts';

/** `"ok"` or `"<code> <path>"`, so each case is one unconditional assertion. */
function outcome(tree: unknown): string {
  const result = validateTree(tree);
  return result.ok ? 'ok' : `${result.code} ${result.path}`;
}

/** Just the rejection code (or `"ok"`). */
function codeOf(tree: unknown): string {
  const result = validateTree(tree);
  return result.ok ? 'ok' : result.code;
}

const text = (value: unknown): unknown => ({ type: 'text', value });
/** Outcome of a tree whose one resource call has input `{ id: value }`. */
const input = (value: unknown): string =>
  outcome(treeWith(text('x'), { job: { resource: 'jobs.get', input: { id: value } } }));
const when = (test: unknown): unknown => treeWith({ type: 'when', test, then: text('x') });

describe('validateTree: accepted trees', () => {
  it('accepts the reference tree', () => {
    const result = validateTree(exampleTree());
    expect(result.ok).toBe(true);
  });

  it('accepts every node type with every optional prop', () => {
    const tree = treeWith({
      type: 'stack',
      gap: 'lg',
      children: [
        { type: 'text', value: 'a', tone: 'muted' },
        { type: 'badge', value: 3, tone: 'success' },
        { type: 'alert', tone: 'danger', title: 'T', body: 'B' },
        { type: 'keyValue', items: [{ label: 'L', value: null }] },
        {
          type: 'when',
          test: {
            all: [
              { eq: [{ bind: 'slot.jobId' }, 'j'] },
              { ne: [1, true] },
              { any: [{ lt: [{ bind: 'data.a.b' }, 2] }, { truthy: false }] },
            ],
          },
          then: { type: 'stack', children: [] },
          else: text('else'),
        },
      ],
    });
    expect(validateTree(tree).ok).toBe(true);
  });

  it('accepts exactly the limits: 200 nodes, depth 12, condition depth 4, 500 code points', () => {
    const children = Array.from({ length: 199 }, () => text('x'));
    expect(validateTree(treeWith({ type: 'stack', children })).ok).toBe(true);
    expect(validateTree(treeWith(nestedStacks(12))).ok).toBe(true);
    expect(validateTree(when(nestedConditions(4))).ok).toBe(true);
    // 500 astral code points (1000 UTF-16 units) is still 500 characters.
    expect(validateTree(treeWith(text('\u{1F600}'.repeat(500)))).ok).toBe(true);
  });

  it('allows ZWJ, LRM and markup characters, which ordinary text needs', () => {
    const value = `a${String.fromCodePoint(0x200d)}b${String.fromCodePoint(0x200e)} <b>&amp;`;
    expect(validateTree(treeWith(text(value))).ok).toBe(true);
  });
});

describe('validateTree: limits', () => {
  it('rejects more than 200 nodes', () => {
    const children = Array.from({ length: 200 }, () => text('x'));
    expect(codeOf(treeWith({ type: 'stack', children }))).toBe('too_many_nodes');
  });

  it('counts when branches as nodes', () => {
    const branch = { type: 'when', test: { truthy: true }, then: text('a'), else: text('b') };
    // 1 stack + 66 × 3 = 199 nodes are fine; one more `when` (3 nodes) is not.
    expect(
      validateTree(treeWith({ type: 'stack', children: Array.from({ length: 66 }, () => branch) }))
        .ok,
    ).toBe(true);
    expect(
      codeOf(treeWith({ type: 'stack', children: Array.from({ length: 67 }, () => branch) })),
    ).toBe('too_many_nodes');
  });

  it('rejects trees deeper than 12', () => {
    expect(codeOf(treeWith(nestedStacks(13)))).toBe('too_deep');
  });

  it('rejects conditions nested deeper than 4', () => {
    expect(codeOf(when(nestedConditions(5)))).toBe('condition_too_deep');
    expect(codeOf(when({ all: [{ any: [{ not: { all: [{ truthy: 1 }] } }] }] }))).toBe(
      'condition_too_deep',
    );
  });

  it('rejects trees over 16 KiB serialized', () => {
    const children = Array.from({ length: 40 }, () => text('x'.repeat(500)));
    expect(outcome(treeWith({ type: 'stack', children }))).toBe('too_large /');
  });

  it('rejects strings over 500 code points', () => {
    expect(outcome(treeWith(text('x'.repeat(501))))).toBe('bad_string /root/value');
  });
});

describe('validateTree: shape', () => {
  it.each([
    ['unknown node type', { type: 'script', value: 'x' }, 'bad_enum'],
    ['missing type', { value: 'x' }, 'bad_enum'],
    ['html prop', { type: 'text', value: 'x', html: '<b>' }, 'unknown_key'],
    ['event handler prop', { type: 'text', value: 'x', onClick: 'alert(1)' }, 'unknown_key'],
    ['href prop', { type: 'badge', value: 'x', href: 'javascript:alert(1)' }, 'unknown_key'],
    ['bad text tone', { type: 'text', value: 'x', tone: 'loud' }, 'bad_enum'],
    ['bad badge tone', { type: 'badge', value: 'x', tone: 'info' }, 'bad_enum'],
    ['bad alert tone', { type: 'alert', tone: 'neutral', body: 'x' }, 'bad_enum'],
    ['missing alert tone', { type: 'alert', body: 'x' }, 'missing_field'],
    ['missing alert body', { type: 'alert', tone: 'info' }, 'missing_field'],
    ['bad stack gap', { type: 'stack', gap: 'xl', children: [] }, 'bad_enum'],
    ['stack children not an array', { type: 'stack', children: {} }, 'bad_type'],
    ['missing stack children', { type: 'stack' }, 'missing_field'],
    ['missing text value', { type: 'text' }, 'missing_field'],
    [
      'keyValue item with extra key',
      { type: 'keyValue', items: [{ label: 'a', value: 1, x: 1 }] },
      'unknown_key',
    ],
    [
      'keyValue label binding',
      { type: 'keyValue', items: [{ label: { bind: 'data.a' }, value: 1 }] },
      'bad_type',
    ],
    ['missing when then', { type: 'when', test: { truthy: true } }, 'missing_field'],
    ['node is an array', [], 'bad_type'],
    ['node is a string', 'text', 'bad_type'],
  ] satisfies [string, unknown, ValidationCode][])('rejects %s', (_label, root, expected) => {
    expect(codeOf(treeWith(root))).toBe(expected);
  });

  it('rejects an object expression, array expression and non-finite number', () => {
    expect(codeOf(treeWith(text({ value: 'x' })))).toBe('unknown_key');
    expect(codeOf(treeWith(text(['x'])))).toBe('bad_type');
    expect(codeOf(treeWith(text(Number.POSITIVE_INFINITY)))).toBe('bad_number');
  });

  it('rejects a wrong protocol, extra top-level keys and a missing root', () => {
    expect(codeOf({ protocol: 2, data: {}, root: text('x') })).toBe('bad_protocol');
    expect(codeOf({ protocol: 1, data: {}, root: text('x'), script: 'x' })).toBe('unknown_key');
    expect(outcome({ protocol: 1, data: {} })).toBe('missing_field /root');
    expect(outcome({ protocol: 1, root: text('x') })).toBe('missing_field /data');
    expect(codeOf(null)).toBe('bad_type');
  });

  it('rejects non-plain objects (class instances)', () => {
    expect(codeOf(treeWith(new Date()))).toBe('bad_type');
  });

  it('rejects bad data requests', () => {
    const request = (value: unknown): unknown => treeWith(text('x'), { job: value });
    expect(codeOf(request({ resource: 'Jobs', input: {} }))).toBe('bad_string');
    expect(codeOf(treeWith(text('x'), { 'bad-name': JOB_REQUEST }))).toBe('bad_string');
    expect(codeOf(request({ ...JOB_REQUEST, url: '/x' }))).toBe('unknown_key');
    expect(outcome(request({ resource: 'jobs.get' }))).toBe('missing_field /data/job/input');
  });

  it('accepts literal and slot-bound resource inputs only', () => {
    expect(input('job_1')).toBe('ok');
    expect(input(12)).toBe('ok');
    expect(input(null)).toBe('ok');
    expect(input({ bind: 'slot.job.id' })).toBe('ok');
    expect(input({ bind: 'data.job.id' })).toBe('bad_bind /data/job/input/id/bind');
    expect(input({ nested: 1 })).toBe('unknown_key /data/job/input/id');
    expect(input([1])).toBe('bad_type /data/job/input/id');
  });

  it('takes alert bodies and titles as plain strings, not expressions', () => {
    expect(outcome(treeWith({ type: 'alert', tone: 'info', body: { bind: 'slot.x' } }))).toBe(
      'bad_type /root/body',
    );
    expect(
      outcome(treeWith({ type: 'alert', tone: 'info', body: 'b', title: { bind: 'slot.x' } })),
    ).toBe('bad_type /root/title');
    expect(outcome(treeWith({ type: 'alert', tone: 'info', body: 1 }))).toBe('bad_type /root/body');
  });
});

describe('validateTree: bindings', () => {
  it.each([
    'job.status',
    'data',
    'data.',
    'data.job.1x',
    'data.job[0]',
    'data.__proto__x.a',
    'data.a.b.c.d.e.f.g',
    'window.location',
    'slot.job-id',
  ])('rejects bind path %j', (path) => {
    expect(outcome(treeWith(text({ bind: path })))).toBe('bad_bind /root/value/bind');
  });

  it('accepts six segments after the root', () => {
    expect(validateTree(treeWith(text({ bind: 'data.a.b.c.d.e.f' }))).ok).toBe(true);
  });

  it('rejects a binding with extra keys', () => {
    expect(codeOf(treeWith(text({ bind: 'data.a', fallback: 'x' })))).toBe('unknown_key');
  });
});

describe('validateTree: conditions', () => {
  it.each([
    ['two operators', { eq: [1, 1], ne: [1, 2] }, 'bad_condition'],
    ['no operator', {}, 'bad_condition'],
    ['unknown operator', { matches: ['a', 'b'] }, 'bad_enum'],
    ['eq with one operand', { eq: [1] }, 'bad_condition'],
    ['gt against a binding', { gt: [1, { bind: 'data.a' }] }, 'bad_number'],
    ['lt against a string', { lt: [1, '2'] }, 'bad_number'],
    ['empty all', { all: [] }, 'bad_condition'],
    ['not of an expression', { not: true }, 'bad_type'],
  ] satisfies [string, unknown, ValidationCode][])('rejects %s', (_label, test, expected) => {
    expect(codeOf(when(test))).toBe(expected);
  });
});

describe('validateTree: string rules', () => {
  it.each([
    ['NUL', 0x0],
    ['tab', 0x9],
    ['line feed', 0xa],
    ['DEL', 0x7f],
    ['C1 control', 0x85],
    ['zero-width space', 0x200b],
    ['line separator', 0x2028],
    ['right-to-left override', 0x202e],
    ['word joiner', 0x2060],
    ['BOM', 0xfeff],
    ['interlinear annotation', 0xfff9],
    ['tag character', 0xe0041],
  ])('rejects %s in a literal', (_label, codePoint) => {
    expect(codeOf(treeWith(text(`a${String.fromCodePoint(codePoint)}b`)))).toBe('bad_string');
  });

  it('rejects lone surrogates', () => {
    expect(codeOf(treeWith(text(`a${String.fromCharCode(0xd800)}b`)))).toBe('bad_string');
  });

  it('applies the rules to alert titles and key-value labels', () => {
    const rlo = String.fromCodePoint(0x202e);
    expect(codeOf(treeWith({ type: 'alert', tone: 'info', body: 'x', title: rlo }))).toBe(
      'bad_string',
    );
    expect(codeOf(treeWith({ type: 'keyValue', items: [{ label: rlo, value: 1 }] }))).toBe(
      'bad_string',
    );
  });
});

describe('validatePanel', () => {
  it('accepts the reference panel', () => {
    const result = validatePanel(panel());
    expect(result.ok ? result.value.diagnosticId : result.code).toBe(DIAGNOSTIC_ID);
  });

  it.each([
    ['uppercase diagnostic id', { diagnosticId: DIAGNOSTIC_ID.toUpperCase() }, '/diagnosticId'],
    ['short diagnostic id', { diagnosticId: 'abc' }, '/diagnosticId'],
    ['non-kebab feature', { feature: 'Installation_Compliance' }, '/feature'],
    ['missing panelId', { panelId: undefined }, '/panelId'],
    ['data array', { data: [] }, '/data'],
    ['data with a non-finite number', { data: { a: Number.NaN } }, '/data'],
    ['invalid tree', { tree: treeWith({ type: 'iframe' }) }, '/tree/root/type'],
  ])('rejects %s', (_label, overrides, path) => {
    const result = validatePanel(panel(overrides));
    expect(result.ok ? 'ok' : result.path).toBe(path);
  });

  it('rejects extra panel keys such as a raw script', () => {
    const result = validatePanel({ ...panel(), script: 'alert(1)' });
    expect(result.ok ? 'ok' : result.code).toBe('unknown_key');
  });

  it('never echoes data or key contents in its message', () => {
    const result = validatePanel({ ...panel(), '<img onerror=x>': 1 });
    expect(result.ok ? 'ok' : result.code).toBe('unknown_key');
    expect(result.ok ? '' : result.message).not.toContain('onerror');
  });
});

describe('validateSlotResponse', () => {
  it('accepts an empty and a non-empty panel list', () => {
    expect(validateSlotResponse({ panels: [] }).ok).toBe(true);
    expect(validateSlotResponse({ panels: [panel(), 'garbage'] }).ok).toBe(true);
  });

  it('rejects a bad envelope and too many panels', () => {
    expect(validateSlotResponse({}).ok).toBe(false);
    expect(validateSlotResponse({ panels: {} }).ok).toBe(false);
    expect(validateSlotResponse({ panels: [], runtimeUrl: 'http://x' }).ok).toBe(false);
    expect(validateSlotResponse({ panels: Array.from({ length: 33 }, panel) }).ok).toBe(false);
  });
});
