// Shared protocol fixtures through the browser's own checks. Every valid `ui-tree` and
// `slot-response` fixture must be accepted and every invalid one rejected, so the browser never
// refuses a document the protocol allows and never renders one it forbids.
//
// Fixtures are read with node:fs (vitest runs in Node, also for the jsdom project), listing the
// directories so a new fixture is picked up without touching this file. Node types are visible
// to test files only (tsconfig.test.json).
//
// Phase 2 conformance hook: the same checks also run over this package's draft fixtures
// (`draft-fixtures/`, the Phase 2 nodes and record sources of docs/plans/phase2-shared-contracts.md)
// until P2-P publishes canonical ones. At merge, canonical form/list/button fixtures land in
// `protocol/fixtures` and are picked up here unchanged; delete `draft-fixtures/` once they cover
// the same cases. Request documents the browser *produces* (`SUBMIT_DOCUMENTS`) are checked the
// other way round: the browser must emit every valid one and never an invalid one.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalBytes } from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';

import { SubmitRequestError, createBrowserClient } from './client.ts';
import type { FormSubmission } from './client.ts';
import { IDEMPOTENCY_KEY_PATTERN } from './draft.ts';
import { isPlainObject, validatePanel, validateTree } from './validate.ts';

// Paths, not URLs: under the jsdom environment the global `URL` is jsdom's, and node:fs rejects it.
const here = dirname(fileURLToPath(import.meta.url));

/** Fixture roots, each laid out as `{valid,invalid}/<document>/*.json`. */
const ROOTS = {
  protocol: join(here, '../../../protocol/fixtures'),
  draft: join(here, '../draft-fixtures'),
} as const;

/**
 * Submit request documents (draft §4). P2-P's canonical name is not fixed yet; list it here
 * when it lands and its fixtures run through the same check.
 */
const SUBMIT_DOCUMENTS = ['submit-request'] as const;

type Root = keyof typeof ROOTS;
type Kind = 'valid' | 'invalid';
type Document = 'ui-tree' | 'slot-response' | (typeof SUBMIT_DOCUMENTS)[number];

function list(kind: Kind, document: Document, root: Root = 'protocol'): string[] {
  const dir = join(ROOTS[root], kind, document);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .toSorted()
    .map((name) => `${root}:${kind}/${document}/${name}`);
}

/** Reads a fixture named `<root>:<kind>/<document>/<file>` (as {@link list} names them). */
const read = (path: string): string => {
  const colon = path.indexOf(':');
  const root = path.slice(0, colon) === 'draft' ? ROOTS.draft : ROOTS.protocol;
  return readFileSync(join(root, path.slice(colon + 1)), 'utf8');
};

const both = (kind: Kind, document: Document): string[] => [
  ...list(kind, document, 'protocol'),
  ...list(kind, document, 'draft'),
];

/**
 * A slot response as the browser handles it: the client's pre-parse limits, JSON.parse and the
 * envelope check, then each panel on its own. The document is accepted only if all pass.
 */
async function acceptsSlotResponse(text: string): Promise<boolean> {
  const client = createBrowserClient({
    fetch: async () =>
      new Response(text, { status: 200, headers: { 'content-type': 'application/json' } }),
  });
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
 * idempotency key, which the client generates), or `null` if the client refuses to send it.
 */
async function emittedBody(fixture: unknown): Promise<Record<string, unknown> | null> {
  if (!isPlainObject(fixture)) return null;
  let sent: unknown = null;
  const client = createBrowserClient({
    fetch: async (_url, init) => {
      sent = JSON.parse(typeof init?.body === 'string' ? init.body : 'null');
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  // Deliberately unchecked: the fixture is whatever the document holds, and the client must
  // cope with (refuse) anything malformed in it.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const submission = fixture as unknown as FormSubmission;
  try {
    await client.submitForm?.(submission);
  } catch (error) {
    if (error instanceof SubmitRequestError) return null;
    throw error;
  }
  return isPlainObject(sent) ? { ...sent } : null;
}

describe('protocol fixtures', () => {
  it.each(['ui-tree', 'slot-response'] as const)('has valid and invalid %s fixtures', (doc) => {
    expect(list('valid', doc).length).toBeGreaterThan(0);
    expect(list('invalid', doc).length).toBeGreaterThan(0);
  });

  it('has draft fixtures for the Phase 2 nodes and the submit request', () => {
    for (const doc of ['ui-tree', 'slot-response', 'submit-request'] as const) {
      expect(list('valid', doc, 'draft').length).toBeGreaterThan(0);
      expect(list('invalid', doc, 'draft').length).toBeGreaterThan(0);
    }
  });

  it.each(both('valid', 'ui-tree'))('accepts %s', (path) => {
    expect(acceptsTree(read(path))).toBe(true);
  });

  it.each(both('invalid', 'ui-tree'))('rejects %s', (path) => {
    expect(acceptsTree(read(path))).toBe(false);
  });

  it.each(both('valid', 'slot-response'))('accepts %s', async (path) => {
    expect(await acceptsSlotResponse(read(path))).toBe(true);
  });

  it.each(both('invalid', 'slot-response'))('rejects %s', async (path) => {
    expect(await acceptsSlotResponse(read(path))).toBe(false);
  });
});

describe.each(SUBMIT_DOCUMENTS)('%s fixtures (the browser emits them)', (doc) => {
  const valid = both('valid', doc);
  const invalid = both('invalid', doc);

  it.runIf(valid.length > 0).each(valid)('emits %s', async (path) => {
    const fixture: unknown = JSON.parse(read(path));
    const body = await emittedBody(fixture);
    expect(body).not.toBeNull();
    const { idempotencyKey, ...rest } = body ?? {};
    expect(idempotencyKey).toMatch(IDEMPOTENCY_KEY_PATTERN);
    const { idempotencyKey: _fixtureKey, ...expected } = isPlainObject(fixture) ? fixture : {};
    expect(rest).toEqual(expected);
  });

  it.runIf(invalid.length > 0).each(invalid)('never emits %s', async (path) => {
    const fixture: unknown = JSON.parse(read(path));
    const body = await emittedBody(fixture);
    // Refused outright, or the browser's own body differs (it generates the key itself and
    // copies only the fields it knows).
    expect(body).not.toEqual(fixture);
  });
});

describe('tree size', () => {
  const encoder = new TextEncoder();
  const trees = [
    ...both('valid', 'ui-tree').map((path): unknown => JSON.parse(read(path))),
    ...both('valid', 'slot-response').flatMap((path): unknown[] => {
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
