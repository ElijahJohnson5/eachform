// Shared protocol fixtures through the browser's own code paths, so the browser never refuses a
// document the protocol allows and never uses one it forbids:
//
// - `ui-tree` and `slot-response`: every valid fixture is accepted, every invalid one rejected
//   (slot responses through `createBrowserClient` with a stub `fetch`, then `validatePanel`);
// - `submit-request`, which the browser *produces*: it emits every valid one (given the same
//   submission) and never an invalid one;
// - `submit-response` and `submit-problem`, which the browser parses: valid ones are accepted by
//   the client, invalid ones are treated as unusable (no panel, no problem members).
//
// No fixture is excluded. Fixtures are read with node:fs (vitest runs in Node, also for the jsdom
// project), listing the directories so a new fixture is picked up without touching this file.
// Node types are visible to test files only (tsconfig.test.json).
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalBytes } from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';

import { SubmitRequestError, createBrowserClient } from './client.ts';
import type {
  ButtonPressSubmission,
  FormSubmission,
  SubmitOutcome,
  SubmitProblem,
} from './client.ts';
import { IDEMPOTENCY_KEY_PATTERN } from './protocol.ts';
import {
  isPlainObject,
  validatePanel,
  validateSubmitProblem,
  validateSubmitResponse,
  validateTree,
} from './validate.ts';

// Paths, not URLs: under the jsdom environment the global `URL` is jsdom's, and node:fs rejects it.
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../../protocol/fixtures');

type Kind = 'valid' | 'invalid';
type Document =
  | 'ui-tree'
  | 'slot-response'
  | 'submit-request'
  | 'submit-response'
  | 'submit-problem';

const DOCUMENTS: readonly Document[] = [
  'ui-tree',
  'slot-response',
  'submit-request',
  'submit-response',
  'submit-problem',
];

function list(kind: Kind, document: Document): string[] {
  return readdirSync(join(FIXTURES, kind, document))
    .filter((name) => name.endsWith('.json'))
    .toSorted()
    .map((name) => `${kind}/${document}/${name}`);
}

const read = (path: string): string => readFileSync(join(FIXTURES, path), 'utf8');

/** A stub `fetch` answering `text` with `status` and `type`, recording the request body. */
function stub(
  text: string,
  status = 200,
  type = 'application/json',
): { fetch: typeof globalThis.fetch; sent: () => unknown } {
  let body: unknown = null;
  return {
    fetch: async (_url, init) => {
      body = JSON.parse(typeof init?.body === 'string' ? init.body : 'null');
      return new Response(text, { status, headers: { 'content-type': type } });
    },
    sent: () => body,
  };
}

/**
 * A slot response as the browser handles it: the client's pre-parse limits, JSON.parse and the
 * envelope check, then each panel on its own. The document is accepted only if all pass.
 */
async function acceptsSlotResponse(text: string): Promise<boolean> {
  const client = createBrowserClient({ fetch: stub(text).fetch });
  try {
    const { panels } = await client.fetchSlot({ slot: 'job.details.sidebar', slotContext: {} });
    return panels.every((panel) => validatePanel(panel).ok);
  } catch {
    return false;
  }
}

const acceptsTree = (text: string): boolean => validateTree(JSON.parse(text)).ok;

/**
 * The body the browser sends for the submission a fixture describes (its fields minus the
 * idempotency key, which the client generates), or `null` if the client refuses to send it. A
 * fixture with `buttonId` is a button press, anything else a form submit.
 */
async function emittedBody(fixture: unknown): Promise<Record<string, unknown> | null> {
  if (!isPlainObject(fixture)) return null;
  const { fetch, sent } = stub('{"panel":null}');
  const client = createBrowserClient({ fetch });
  try {
    // Deliberately unchecked: the fixture is whatever the document holds, and the client must
    // cope with (refuse) anything malformed in it.
    if (Object.hasOwn(fixture, 'buttonId')) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      await client.pressButton?.(fixture as unknown as ButtonPressSubmission);
    } else {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion
      await client.submitForm?.(fixture as unknown as FormSubmission);
    }
  } catch (error) {
    if (error instanceof SubmitRequestError) return null;
    throw error;
  }
  const body = sent();
  return isPlainObject(body) ? { ...body } : null;
}

/** The outcome of a form submit answered with `text` and `status` (`submit-response`/-problem). */
async function submitAnswered(text: string, status: number): Promise<SubmitOutcome> {
  const type = status === 200 ? 'application/json' : 'application/problem+json';
  const client = createBrowserClient({ fetch: stub(text, status, type).fetch, retryDelayMs: 0 });
  const outcome = await client.submitForm?.({
    slot: 'job.details.sidebar',
    slotContext: { jobId: 'job_123' },
    feature: 'installation-compliance',
    panelId: 'inspection-panel',
    formId: 'inspection',
    values: {},
  });
  if (outcome === undefined) throw new Error('the browser client submits forms');
  return outcome;
}

/** The HTTP status a problem fixture is answered with: its own, or 500 when that is invalid. */
function statusOf(fixture: unknown): number {
  const status = isPlainObject(fixture) ? fixture['status'] : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599
    ? status
    : 500;
}

const problemOf = (outcome: SubmitOutcome): SubmitProblem | undefined =>
  outcome.kind === 'ok' ? undefined : outcome.problem;

describe('protocol fixtures', () => {
  it.each(DOCUMENTS)('has valid and invalid %s fixtures', (doc) => {
    expect(list('valid', doc).length).toBeGreaterThan(0);
    expect(list('invalid', doc).length).toBeGreaterThan(0);
  });

  it.each(list('valid', 'ui-tree'))('accepts %s', (path) => {
    expect(acceptsTree(read(path))).toBe(true);
  });

  it.each(list('invalid', 'ui-tree'))('rejects %s', (path) => {
    expect(acceptsTree(read(path))).toBe(false);
  });

  it.each(list('valid', 'slot-response'))('accepts %s', async (path) => {
    expect(await acceptsSlotResponse(read(path))).toBe(true);
  });

  it.each(list('invalid', 'slot-response'))('rejects %s', async (path) => {
    expect(await acceptsSlotResponse(read(path))).toBe(false);
  });
});

describe('submit-request fixtures (the browser emits them)', () => {
  it.each(list('valid', 'submit-request'))('emits %s', async (path) => {
    const fixture: unknown = JSON.parse(read(path));
    const body = await emittedBody(fixture);
    expect(body).not.toBeNull();
    const { idempotencyKey, ...rest } = body ?? {};
    expect(idempotencyKey).toMatch(IDEMPOTENCY_KEY_PATTERN);
    const { idempotencyKey: _fixtureKey, ...expected } = isPlainObject(fixture) ? fixture : {};
    expect(rest).toEqual(expected);
  });

  it.each(list('invalid', 'submit-request'))('never emits %s', async (path) => {
    const fixture: unknown = JSON.parse(read(path));
    const body = await emittedBody(fixture);
    // Refused outright, or the browser's own body differs (it generates the key itself and
    // copies only the members of the variant it sends).
    expect(body).not.toEqual(fixture);
  });
});

describe('submit-response fixtures (the browser parses them)', () => {
  it.each(list('valid', 'submit-response'))('accepts %s', async (path) => {
    const text = read(path);
    expect(validateSubmitResponse(JSON.parse(text)).ok).toBe(true);
    const outcome = await submitAnswered(text, 200);
    expect(outcome.kind).toBe('ok');
    // A valid answer gives the refreshed panel or `null`, never `undefined` (unusable).
    expect(outcome.kind === 'ok' ? outcome.panel : undefined).not.toBeUndefined();
  });

  it.each(list('invalid', 'submit-response'))('treats %s as unusable', async (path) => {
    const text = read(path);
    expect(validateSubmitResponse(JSON.parse(text)).ok).toBe(false);
    const outcome = await submitAnswered(text, 200);
    expect(outcome).toMatchObject({ kind: 'ok', panel: undefined });
  });
});

describe('submit-problem fixtures (the browser parses them)', () => {
  it.each(list('valid', 'submit-problem'))('accepts %s', async (path) => {
    const text = read(path);
    const fixture: unknown = JSON.parse(text);
    expect(validateSubmitProblem(fixture).ok).toBe(true);
    const outcome = await submitAnswered(text, statusOf(fixture));
    const code = isPlainObject(fixture) ? fixture['code'] : undefined;
    expect(outcome.kind).toBe(code === 'version_conflict' ? 'conflict' : 'rejected');
    expect(problemOf(outcome)?.code).toBe(code);
  });

  it.each(list('invalid', 'submit-problem'))('treats %s as unusable', async (path) => {
    const text = read(path);
    const fixture: unknown = JSON.parse(text);
    expect(validateSubmitProblem(fixture).ok).toBe(false);
    const outcome = await submitAnswered(text, statusOf(fixture));
    expect(outcome.kind).toBe('rejected');
    expect(problemOf(outcome)).toEqual({
      status: statusOf(fixture),
      fieldErrors: [],
      reasons: [],
    });
  });
});

describe('tree size', () => {
  const encoder = new TextEncoder();
  const trees = [
    ...list('valid', 'ui-tree').map((path): unknown => JSON.parse(read(path))),
    ...list('valid', 'slot-response').flatMap((path): unknown[] => {
      const response: { panels: { tree: unknown }[] } = JSON.parse(read(path));
      return response.panels.map((panel) => panel.tree);
    }),
  ];

  // The validator measures `JSON.stringify`; the protocol measures the RFC 8785 canonical form.
  it.each(trees.map((tree, index) => [index, tree] as const))(
    'JSON.stringify size equals the canonical size (tree %i)',
    (_index, tree) => {
      expect(encoder.encode(JSON.stringify(tree)).byteLength).toBe(canonicalBytes(tree).length);
    },
  );

  it('equals the canonical size for numbers, escapes and astral text', () => {
    const tree = {
      protocol: 1,
      data: {},
      root: {
        type: 'text',
        value: [1e21, 5e-7, -0, 0.1, 9e15, 'q"\\', '\u{1F600}', String.fromCodePoint(0xe9)],
      },
    };
    expect(encoder.encode(JSON.stringify(tree)).byteLength).toBe(canonicalBytes(tree).length);
  });
});
