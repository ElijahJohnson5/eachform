// The conversation loop state machine and the generic prompt (ADR-0023).
import { describe, expect, it } from 'vitest';

import { nextPhase, refusal } from './loop.ts';
import { SYSTEM_PROMPT } from './prompt.ts';
import {
  applyPatch,
  createScriptedAdapter,
  NO_SCRIPTED_REPLY,
  parseScript,
} from './scripted-adapter.ts';
import { conversationFor, installedAs } from './test-fixtures.ts';

describe('nextPhase', () => {
  it.each([
    ['clarification', false, 'clarifying'],
    ['clarification', true, 'clarifying'],
    ['draft', false, 'previewing'],
    ['draft', true, 'previewing'],
    ['unsupported', false, 'open'],
    ['unsupported', true, 'previewing'],
    ['invalid', false, 'open'],
    ['invalid', true, 'previewing'],
  ] as const)('%s (had a draft: %s) → %s', (outcome, hasDraft, phase) => {
    expect(nextPhase(outcome, hasDraft)).toBe(phase);
  });
});

describe('refusal', () => {
  const fresh = conversationFor('equipment-management', 0);
  it('admits a current conversation', () => {
    expect(refusal(fresh, 0, undefined)).toBeUndefined();
  });
  it('checks the base before the draft version, and the version before the turn limit', () => {
    const everything = {
      ...fresh,
      version: 4,
      authorTurns: 20,
      installed: installedAs(`sha256:${'f'.repeat(64)}`, { version: '1.1.0', cause: 'restored' }),
    };
    expect(refusal(everything, 3, undefined)?.code).toBe('stale_base');
    expect(refusal({ ...everything, installed: fresh.installed }, 3, undefined)?.code).toBe(
      'stale_draft',
    );
    expect(refusal({ ...everything, installed: fresh.installed }, 4, undefined)?.code).toBe(
      'turn_limit',
    );
    const unknown = { code: 'base_unknown', message: 'Unknown base.' };
    expect(refusal(everything, 3, unknown)).toBe(unknown);
    expect(refusal(everything, 3, undefined)?.message).toContain(
      'from revision 1.0.0: revision 1.1.0 was restored.',
    );
  });
});

describe('the generic prompt', () => {
  it('names no feature, page or demo content', () => {
    expect(SYSTEM_PROMPT).not.toMatch(/equipment|issue|fieldops|shop lead|supervisor|technician/i);
  });
});

function scriptedRequest(repairs: number) {
  return {
    system: '',
    brief: { document: {}, digest: '' },
    conversation: [],
    message: 'well HELLO there',
    repairs: Array.from({ length: repairs }, () => ({
      output: '',
      reason: 'output' as const,
      problems: [],
    })),
  };
}

describe('the scripted adapter', () => {
  it('applies patches to a copy', () => {
    const document = { a: { b: [1, 2] } };
    expect(
      applyPatch(document, [
        { op: 'add', path: '/a/b/-', value: 3 },
        { op: 'replace', path: '/a/c', value: 'x' },
        { op: 'remove', path: '/a/b/0' },
      ]),
    ).toEqual({ a: { b: [2, 3], c: 'x' } });
    expect(document).toEqual({ a: { b: [1, 2] } });
  });

  it('answers the first matching step for the attempt, otherwise unsupported', async () => {
    const adapter = createScriptedAdapter(
      parseScript({
        script: 1,
        steps: [
          { when: { includes: ['Hello'] }, reply: { raw: 'first' } },
          { when: { includes: ['hello'], attempt: 1 }, reply: { raw: 'repair' } },
        ],
      }),
    );
    const signal = new AbortController().signal;
    expect(await adapter.propose(scriptedRequest(0), signal)).toBe('first');
    expect(await adapter.propose(scriptedRequest(1), signal)).toBe('repair');
    expect(await adapter.propose(scriptedRequest(2), signal)).toMatchObject({
      kind: 'unsupported',
      message: NO_SCRIPTED_REPLY,
    });
  });

  it('refuses a malformed script', () => {
    expect(() => parseScript({ script: 1, steps: [{ when: {} }] })).toThrow(/step 0/);
    expect(() => parseScript({ steps: [] })).toThrow(/script: 1/);
  });
});
