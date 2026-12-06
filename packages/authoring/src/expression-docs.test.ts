import type { CapabilityCatalog } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { expressionDocs } from './expression-docs.ts';
import { catalog } from './test-fixtures.ts';
import { catalogTools } from './tool-catalog.ts';

/** The reference catalog with `storage.expressions` as given. */
function host(expressions: readonly ('conditions' | 'computed')[] | undefined): CapabilityCatalog {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the committed reference catalog
  const edited = structuredClone(catalog) as CapabilityCatalog;
  if (edited.storage) {
    if (expressions === undefined) delete edited.storage.expressions;
    else edited.storage.expressions = [...expressions];
  }
  return edited;
}

describe('computed value and condition docs for the model', () => {
  it('describe only what the host evaluates', () => {
    expect(Object.keys(expressionDocs(['computed']))).toEqual(['computed']);
    const described: unknown = JSON.parse(
      catalogTools(host(['conditions', 'computed'])).describe('storage') ?? '',
    );
    expect(described).toMatchObject({
      expressions: {
        computed: { compute: expect.stringContaining('"daysBetween"') },
        conditions: { rules: expect.stringContaining('above the entry') },
      },
    });
    const older: unknown = JSON.parse(catalogTools(host(undefined)).describe('storage') ?? '');
    expect(Object.keys(Object(older))).not.toContain('expressions');
  });

  it('let a search for a total or a conditional field find the storage entry', () => {
    const tools = catalogTools(host(['conditions', 'computed']));
    expect(tools.search('computed total')).toContain('storage (record storage)');
    expect(tools.search('show when')).toContain('storage (record storage)');
  });
});
