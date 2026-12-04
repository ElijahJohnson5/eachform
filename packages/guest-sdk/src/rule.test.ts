import { describe, expect, it } from 'vitest';

import { runGuard } from './guest-entry.ts';
import {
  defineRuleGuard,
  denyMessage,
  evaluateRules,
  type GuardRules,
  holds,
  lookup,
  MAX_CONDITION_DEPTH,
} from './rule.ts';

const input = {
  job: { id: 'job_1', kind: 'commercial', valueCents: 500_001, status: 'in_progress' },
  evidence: {
    verifiedPhotoRefs: [{ id: 'p1' }, { id: 'p2' }],
    checklistComplete: true,
    supervisorApproval: null,
  },
};

const rules: GuardRules = {
  protocol: 1,
  hook: 'job.beforeComplete',
  plan: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
  rules: [
    {
      id: 'photos',
      when: { field: '/job/kind', equals: 'commercial' },
      require: { count: '/evidence/verifiedPhotoRefs', atLeast: 3 },
      deny: {
        reasonCode: 'compliance.photos_missing',
        message: '3 verified photos required, {count:/evidence/verifiedPhotoRefs} provided',
      },
    },
    {
      id: 'approval',
      when: {
        all: [
          { field: '/job/kind', equals: 'commercial' },
          { field: '/job/valueCents', greaterThan: 500_000 },
        ],
      },
      require: {
        all: [
          { present: '/evidence/supervisorApproval' },
          { field: '/evidence/supervisorApproval/approved', equals: true },
        ],
      },
      deny: { reasonCode: 'compliance.supervisor_approval_missing', message: 'approval required' },
    },
  ],
};

describe('lookup', () => {
  it('walks own object members only', () => {
    expect(lookup(input, '/job/valueCents')).toBe(500_001);
    expect(lookup(input, '/evidence/supervisorApproval')).toBeNull();
    expect(lookup(input, '/evidence/supervisorApproval/approved')).toBeUndefined();
    expect(lookup(input, '/evidence/verifiedPhotoRefs/length')).toBeUndefined();
    expect(lookup(input, '/job/toString')).toBeUndefined();
    expect(lookup(input, '/nope')).toBeUndefined();
    expect(() => lookup(input, 'job')).toThrow(TypeError);
  });
});

describe('holds', () => {
  it.each([
    [{ field: '/job/kind', equals: 'commercial' }, true],
    [{ field: '/job/kind', equals: 'standard' }, false],
    [{ field: '/job/valueCents', equals: 500_001 }, true],
    [{ field: '/job/valueCents', equals: '500001' }, false],
    [{ field: '/evidence/checklistComplete', equals: true }, true],
    [{ field: '/evidence/checklistComplete', equals: 1 }, false],
    [{ field: '/job/valueCents', atLeast: 500_001 }, true],
    [{ field: '/job/valueCents', atMost: 500_000 }, false],
    [{ field: '/job/valueCents', greaterThan: 500_000 }, true],
    [{ field: '/job/valueCents', lessThan: 500_001 }, false],
    [{ field: '/job/kind', greaterThan: 0 }, false],
    [{ field: '/job/missing', atLeast: 0 }, false],
    [{ count: '/evidence/verifiedPhotoRefs', equals: 2 }, true],
    [{ count: '/evidence/verifiedPhotoRefs', atLeast: 3 }, false],
    [{ count: '/job/kind', atLeast: 0 }, false],
    [{ present: '/evidence/supervisorApproval' }, false],
    [{ present: '/job/id' }, true],
    [{ present: '/job/nope' }, false],
    [{ all: [{ present: '/job/id' }, { field: '/job/kind', equals: 'commercial' }] }, true],
    [{ all: [{ present: '/job/id' }, { field: '/job/kind', equals: 'standard' }] }, false],
    [{ any: [{ present: '/job/nope' }, { field: '/job/kind', equals: 'commercial' }] }, true],
    [{ any: [{ present: '/job/nope' }, { field: '/job/kind', equals: 'standard' }] }, false],
  ])('%j is %s', (condition, expected) => {
    expect(holds(condition, input)).toBe(expected);
  });

  it.each([
    [null],
    [{}],
    [{ field: '/job/valueCents' }],
    [{ field: '/job/valueCents', atLeast: 1, atMost: 2 }],
    [{ field: '/job/valueCents', atLeast: '1' }],
    [{ field: '/job/kind', equals: null }],
    [{ all: [] }],
    [{ any: 'x' }],
    [{ present: 3 }],
  ])('refuses the malformed condition %j', (condition) => {
    expect(() => holds(condition, input)).toThrow(TypeError);
  });

  it('bounds nesting', () => {
    let deep: unknown = { present: '/job/id' };
    for (let i = 0; i < MAX_CONDITION_DEPTH; i += 1) deep = { all: [deep] };
    expect(() => holds(deep, input)).toThrow(/nested too deeply/);
  });
});

describe('evaluateRules', () => {
  it('denies with the first applying rule that is not met', () => {
    expect(evaluateRules(rules, input)).toEqual({
      allowed: false,
      reasonCode: 'compliance.photos_missing',
      message: '3 verified photos required, 2 provided',
    });
    const photos = {
      ...input.evidence,
      verifiedPhotoRefs: [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
    };
    expect(evaluateRules(rules, { ...input, evidence: photos })).toEqual({
      allowed: false,
      reasonCode: 'compliance.supervisor_approval_missing',
      message: 'approval required',
    });
    const approved = { ...photos, supervisorApproval: { approved: true, approverId: 'u' } };
    expect(evaluateRules(rules, { ...input, evidence: approved })).toEqual({ allowed: true });
  });

  it('skips rules that do not apply', () => {
    const standard = { ...input, job: { ...input.job, kind: 'standard' } };
    expect(evaluateRules(rules, standard)).toEqual({ allowed: true });
  });

  it('fills count placeholders, 0 for a non-array', () => {
    expect(denyMessage('{count:/evidence/verifiedPhotoRefs} of 3', input)).toBe('2 of 3');
    expect(denyMessage('{count:/job/kind} and {count:/x}', input)).toBe('0 and 0');
    expect(denyMessage('no {placeholder}', input)).toBe('no {placeholder}');
  });
});

describe('defineRuleGuard', () => {
  it('runs through the guest glue like a hand-written guard', () => {
    let output = '';
    runGuard(defineRuleGuard(rules), {
      inputString: () =>
        JSON.stringify({
          protocol: 1,
          context: { tenantId: 't', actor: { id: 'u', roles: [] } },
          input,
        }),
      outputString: (text) => {
        output = text;
      },
    });
    expect(JSON.parse(output)).toEqual({
      allowed: false,
      reasonCode: 'compliance.photos_missing',
      message: '3 verified photos required, 2 provided',
    });
  });

  it.each([
    [{ ...rules, protocol: 2 }],
    [{ ...rules, rules: [] }],
    [{ ...rules, rules: [{ id: 'x', deny: { reasonCode: 'a', message: 'b' } }] }],
    [{ ...rules, rules: [{ id: 'x', require: { present: '/a' }, deny: { reasonCode: 'a' } }] }],
  ])('refuses malformed rule data up front', (data) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- deliberately malformed
    expect(() => defineRuleGuard(data as unknown as GuardRules)).toThrow(TypeError);
  });
});
