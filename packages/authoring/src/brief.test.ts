import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import { digestJson } from '@eachform/protocol';
// What a model sees (ADR-0023): the self-contained plan schema and the scoped brief.
import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';

import { buildBrief, HOST_DECIDES_NOTE } from './brief.ts';
import { parsePreviewFixtures } from './fixtures.ts';
import { selfContainedPlanSchema } from './schema-bundle.ts';
import { catalog, contract, fixtures, plans } from './test-fixtures.ts';

// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the committed catalog is valid
const fieldops = catalog as CapabilityCatalog;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a committed reference plan
const equipment = plans[0] as FeaturePlan;

function brief() {
  return buildBrief({
    catalog: fieldops,
    catalogDigest: digestJson(catalog),
    contractDigest: digestJson(contract),
    base: {
      kind: 'installed',
      feature: 'equipment-management',
      version: '1.0.0',
      artifactDigest: `sha256:${'a'.repeat(64)}`,
      manifestDigest: `sha256:${'b'.repeat(64)}`,
      plan: equipment,
    },
    fixtures: parsePreviewFixtures(fixtures[0]),
  });
}

describe('selfContainedPlanSchema', () => {
  it('has no external references and accepts every reference page plan', () => {
    const { schema, digest } = selfContainedPlanSchema();
    const text = JSON.stringify(schema);
    expect(text).not.toMatch(/"\$ref":"(?!#)/);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const validate = new Ajv2020({ strict: false, allErrors: true }).compile(schema);
    for (const plan of plans) expect(validate(plan)).toBe(true);
    expect(validate({ ...equipment, extra: true })).toBe(false);
  });
});

describe('buildBrief', () => {
  it('is deterministic and pinned to the catalog and contract digests', () => {
    const first = brief();
    expect(brief().digest).toBe(first.digest);
    expect(first.document['pins']).toEqual({
      catalog: digestJson(catalog),
      contract: digestJson(contract),
    });
  });

  it('offers only authorable capabilities and declared roles, and says the host decides', () => {
    const { document } = brief();
    const offered = Object.keys(document['capabilities'] ?? {});
    for (const id of offered) expect(fieldops.capabilities[id]?.authorable).toBe(true);
    const hidden = Object.entries(fieldops.capabilities).filter(([, c]) => !c?.authorable);
    for (const [id] of hidden) expect(offered).not.toContain(id);
    const roles = document['roles'];
    expect(roles).toMatchObject({
      declared: {
        technician: expect.anything(),
        supervisor: expect.anything(),
        admin: expect.anything(),
      },
      note: HOST_DECIDES_NOTE,
      pageSurfaces: { 'custom.page': ['supervisor', 'admin'] },
    });
  });

  it('carries no credentials, live records or other tenants', () => {
    const text = JSON.stringify(brief().document);
    expect(text).not.toMatch(/token|secret|password|apiKey|tenant-|broker/i);
    expect(text).toContain('Synthetic sample data');
  });
});
