// Shared protocol fixtures through the browser's own checks. Every valid `ui-tree` and
// `slot-response` fixture must be accepted and every invalid one rejected, so the browser never
// refuses a document the protocol allows and never renders one it forbids.
//
// Fixtures are read with node:fs (vitest runs in Node, also for the jsdom project), listing the
// directories so a new fixture is picked up without touching this file. Node types are visible
// to test files only (tsconfig.test.json).
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalBytes } from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';

import { createBrowserClient } from './client.ts';
import { validatePanel, validateTree } from './validate.ts';

// Paths, not URLs: under the jsdom environment the global `URL` is jsdom's, and node:fs rejects it.
const fixtures = join(dirname(fileURLToPath(import.meta.url)), '../../../protocol/fixtures');

type Kind = 'valid' | 'invalid';
type Document = 'ui-tree' | 'slot-response';

function list(kind: Kind, document: Document): string[] {
  return readdirSync(join(fixtures, kind, document))
    .filter((name) => name.endsWith('.json'))
    .toSorted()
    .map((name) => `${kind}/${document}/${name}`);
}

const read = (path: string): string => readFileSync(join(fixtures, path), 'utf8');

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

describe('protocol fixtures', () => {
  it.each(['ui-tree', 'slot-response'] as const)('has valid and invalid %s fixtures', (doc) => {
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
