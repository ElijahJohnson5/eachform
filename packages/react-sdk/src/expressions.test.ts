import { describe, expect, it } from 'vitest';

import { evaluate, resolveBinding, test, toScalar } from './expressions.ts';
import type { Scope } from './expressions.ts';
import type { Condition } from './protocol.ts';

const scope: Scope = {
  data: {
    job: {
      valueCents: 750000,
      status: 'in_progress',
      photoCount: 0,
      checklistComplete: false,
      note: '',
      owner: null,
      tags: ['a'],
      nested: { deeper: { value: 'x' } },
      empty: {},
      one: 1,
    },
  },
  slot: { jobId: 'job_123' },
};

describe('resolveBinding', () => {
  it('resolves data and slot paths', () => {
    expect(resolveBinding('data.job.status', scope)).toBe('in_progress');
    expect(resolveBinding('data.job.valueCents', scope)).toBe(750000);
    expect(resolveBinding('data.job.nested.deeper.value', scope)).toBe('x');
    expect(resolveBinding('slot.jobId', scope)).toBe('job_123');
  });

  it('resolves missing members and paths through non-objects to null', () => {
    expect(resolveBinding('data.job.missing', scope)).toBeNull();
    expect(resolveBinding('data.other.status', scope)).toBeNull();
    expect(resolveBinding('slot.jobId.length', scope)).toBeNull();
    expect(resolveBinding('data.job.owner.name', scope)).toBeNull();
    // Arrays are not objects for bindings: no indices, no `length`.
    expect(resolveBinding('data.job.tags.length', scope)).toBeNull();
  });

  it('resolves objects and arrays as they are; they display as nothing', () => {
    expect(resolveBinding('data.job.nested', scope)).toEqual({ deeper: { value: 'x' } });
    expect(resolveBinding('data.job.tags', scope)).toEqual(['a']);
    expect(toScalar(resolveBinding('data.job.nested', scope))).toBeNull();
    expect(toScalar(resolveBinding('data.job.tags', scope))).toBeNull();
    expect(toScalar(resolveBinding('data.job.photoCount', scope))).toBe(0);
  });

  it('never walks the prototype chain', () => {
    expect(resolveBinding('data.job.constructor', scope)).toBeNull();
    expect(resolveBinding('data.job.toString', scope)).toBeNull();
    expect(resolveBinding('data.job.status.length', scope)).toBeNull();
  });

  it('keeps null and falsy scalars', () => {
    expect(resolveBinding('data.job.owner', scope)).toBeNull();
    expect(resolveBinding('data.job.photoCount', scope)).toBe(0);
    expect(resolveBinding('data.job.checklistComplete', scope)).toBe(false);
    expect(resolveBinding('data.job.note', scope)).toBe('');
  });
});

describe('evaluate', () => {
  it('returns literals unchanged and resolves bindings', () => {
    expect(evaluate('text', scope)).toBe('text');
    expect(evaluate(1.5, scope)).toBe(1.5);
    expect(evaluate(true, scope)).toBe(true);
    expect(evaluate(null, scope)).toBeNull();
    expect(evaluate({ bind: 'slot.jobId' }, scope)).toBe('job_123');
  });
});

describe('test', () => {
  const cases: readonly [string, Condition, boolean][] = [
    ['gt true', { gt: [{ bind: 'data.job.valueCents' }, 500000] }, true],
    ['gt false', { gt: [{ bind: 'data.job.valueCents' }, 750000] }, false],
    ['lt true', { lt: [{ bind: 'data.job.photoCount' }, 1] }, true],
    ['gt on a string is false', { gt: [{ bind: 'data.job.status' }, 0] }, false],
    ['lt on a string is false', { lt: [{ bind: 'data.job.status' }, 0] }, false],
    ['gt on missing is false', { gt: [{ bind: 'data.job.missing' }, -1] }, false],
    ['lt on missing is false', { lt: [{ bind: 'data.job.missing' }, 1] }, false],
    ['eq strings', { eq: [{ bind: 'data.job.status' }, 'in_progress'] }, true],
    ['eq is strict', { eq: [{ bind: 'data.job.photoCount' }, '0'] }, false],
    ['eq missing and null', { eq: [{ bind: 'data.job.missing' }, null] }, true],
    ['ne', { ne: [{ bind: 'slot.jobId' }, 'job_999'] }, true],
    ['truthy string', { truthy: { bind: 'data.job.status' } }, true],
    ['truthy empty string', { truthy: { bind: 'data.job.note' } }, false],
    ['truthy zero', { truthy: { bind: 'data.job.photoCount' } }, false],
    ['truthy false', { truthy: { bind: 'data.job.checklistComplete' } }, false],
    ['truthy null', { truthy: { bind: 'data.job.owner' } }, false],
    ['eq numbers (1 equals 1.0)', { eq: [{ bind: 'data.job.one' }, 1.0] }, true],
    ['eq is strict across types', { eq: [{ bind: 'data.job.checklistComplete' }, 0] }, false],
    ['eq empty string and null', { eq: [{ bind: 'data.job.note' }, null] }, false],
    ['eq object and null', { eq: [{ bind: 'data.job.nested' }, null] }, false],
    [
      'eq object with itself',
      { eq: [{ bind: 'data.job.nested' }, { bind: 'data.job.nested' }] },
      false,
    ],
    ['eq array with itself', { eq: [{ bind: 'data.job.tags' }, { bind: 'data.job.tags' }] }, false],
    ['ne object and null', { ne: [{ bind: 'data.job.nested' }, null] }, true],
    ['ne equal strings', { ne: [{ bind: 'slot.jobId' }, 'job_123'] }, false],
    ['gt on a boolean is false', { gt: [{ bind: 'data.job.checklistComplete' }, -1] }, false],
    ['gt on an object is false', { gt: [{ bind: 'data.job.nested' }, -1] }, false],
    ['gt on a numeric string is false', { gt: ['5', 1] }, false],
    ['lt equal is false', { lt: [{ bind: 'data.job.photoCount' }, 0] }, false],
    ['truthy object', { truthy: { bind: 'data.job.nested' } }, true],
    ['truthy empty object', { truthy: { bind: 'data.job.empty' } }, true],
    ['truthy array', { truthy: { bind: 'data.job.tags' } }, true],
    ['truthy "false" string', { truthy: 'false' }, true],
    ['truthy "0" string', { truthy: '0' }, true],
    ['truthy missing', { truthy: { bind: 'data.job.missing' } }, false],
    ['truthy prototype member', { truthy: { bind: 'data.job.constructor' } }, false],
    ['not', { not: { truthy: { bind: 'data.job.checklistComplete' } } }, true],
    ['all', { all: [{ truthy: 1 }, { truthy: 'x' }] }, true],
    ['all with a false', { all: [{ truthy: 1 }, { truthy: 0 }] }, false],
    ['any', { any: [{ truthy: 0 }, { truthy: 'x' }] }, true],
    ['any all false', { any: [{ truthy: 0 }, { truthy: null }] }, false],
  ];

  it.each(cases)('%s', (_label, condition, expected) => {
    expect(test(condition, scope)).toBe(expected);
  });
});
