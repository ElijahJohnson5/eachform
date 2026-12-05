// The adapter result contract (ADR-0023): strict shape, kind-specific members and bounds.
import { describe, expect, it } from 'vitest';

import { ENVELOPE_SCHEMA, parseAuthoringResult } from './result.ts';

const envelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  kind: 'clarify',
  message: 'Which role?',
  about: 'role',
  options: [
    { value: 'supervisor', label: 'Supervisors' },
    { value: 'admin', label: 'Admins' },
  ],
  planJson: '',
  notes: [],
  ...overrides,
});

const problems = (value: unknown): readonly string[] => {
  const parsed = parseAuthoringResult(value);
  return parsed.ok ? [] : parsed.problems;
};

describe('parseAuthoringResult', () => {
  it('accepts a clarifying question with role options', () => {
    expect(parseAuthoringResult(envelope())).toEqual({
      ok: true,
      result: {
        kind: 'clarify',
        question: 'Which role?',
        about: 'role',
        options: [
          { value: 'supervisor', label: 'Supervisors' },
          { value: 'admin', label: 'Admins' },
        ],
      },
    });
  });

  it('accepts a plan carried as JSON text', () => {
    const parsed = parseAuthoringResult(
      envelope({
        kind: 'plan',
        message: 'Draft.',
        about: 'none',
        options: [],
        planJson: '{"planVersion":1}',
        notes: ['an assumption'],
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      result: {
        kind: 'plan',
        summary: 'Draft.',
        plan: { planVersion: 1 },
        notes: ['an assumption'],
      },
    });
  });

  it('accepts an unsupported explanation with alternatives', () => {
    const parsed = parseAuthoringResult(
      envelope({
        kind: 'unsupported',
        message: 'No SMS.',
        about: 'none',
        options: [{ value: 'internal-note', label: 'An internal note' }],
        notes: ['text the customer'],
      }),
    );
    expect(parsed.ok && parsed.result.kind).toBe('unsupported');
  });

  it.each([
    ['not an object', 'text'],
    ['an extra member', envelope({ extra: 1 })],
    ['a missing member', (({ notes: _notes, ...rest }) => rest)(envelope())],
    ['an unknown kind', envelope({ kind: 'publish' })],
    ['a plan on a question', envelope({ planJson: '{}' })],
    ['a role question with one option', envelope({ options: [{ value: 'admin', label: 'A' }] })],
    [
      'an option value with spaces',
      envelope({
        options: [
          { value: 'shop lead', label: 'A' },
          { value: 'admin', label: 'B' },
        ],
      }),
    ],
    [
      'a plan that is not JSON',
      envelope({ kind: 'plan', about: 'none', options: [], planJson: '{' }),
    ],
    [
      'a plan that is an array',
      envelope({ kind: 'plan', about: 'none', options: [], planJson: '[]' }),
    ],
    ['a too long message', envelope({ message: 'x'.repeat(1201) })],
    ['a hidden character', envelope({ message: `Which${String.fromCodePoint(0x20_2e)}role?` })],
    [
      'too many options',
      envelope({ options: Array.from({ length: 9 }, (_, i) => ({ value: `r${i}`, label: 'R' })) }),
    ],
    [
      'a plan over 64 KiB',
      envelope({
        kind: 'plan',
        about: 'none',
        options: [],
        planJson: JSON.stringify({ a: 'x'.repeat(70_000) }),
      }),
    ],
  ])('refuses %s', (_name, value) => {
    expect(problems(value).length).toBeGreaterThan(0);
  });

  it('has a structured-output schema with no length constraints and closed objects', () => {
    const text = JSON.stringify(ENVELOPE_SCHEMA);
    expect(text).not.toMatch(/minLength|maxLength|minItems|maxItems|"\$ref"/);
    expect(ENVELOPE_SCHEMA).toMatchObject({ type: 'object', additionalProperties: false });
  });
});
