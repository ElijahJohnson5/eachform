import { describe, expect, it } from 'vitest';

import { evaluate, resolveBinding, test } from './expressions.ts';
import type { Scope } from './expressions.ts';
import type { Condition } from './wire-draft.ts';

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

  it('resolves missing values, objects and arrays to null', () => {
    expect(resolveBinding('data.job.missing', scope)).toBeNull();
    expect(resolveBinding('data.other.status', scope)).toBeNull();
    expect(resolveBinding('slot.jobId.length', scope)).toBeNull();
    expect(resolveBinding('data.job.nested', scope)).toBeNull();
    expect(resolveBinding('data.job.tags', scope)).toBeNull();
    expect(resolveBinding('data.job.tags.length', scope)).toBeNull();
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
    ['truthy object resolves to null', { truthy: { bind: 'data.job.nested' } }, false],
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
