import { digestJson } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { HOST, check, codes } from './check-test-support.ts';
import { resourceView } from './test-plans.ts';

describe('checkPlan', () => {
  it('accepts a plan over authorable capabilities, warning about optional context', () => {
    const result = check();
    expect(result.ok).toBe(true);
    expect(codes(result)).toEqual([
      'plan.binding.optional_context /pages/summary/view/source/input/jobId',
    ]);
    expect(result.catalogDigest).toBe(HOST.catalogDigest);
  });

  it('refuses stale pins with the current digest as the alternative', () => {
    const stale = `sha256:${'0'.repeat(64)}`;
    const result = check((plan) => {
      plan.pins = { catalog: stale, contract: stale };
    });
    expect(result.ok).toBe(false);
    expect(codes(result)).toContain('plan.pin.stale_catalog /pins/catalog');
    expect(codes(result)).toContain('plan.pin.stale_contract /pins/contract');
    const diagnostic = result.diagnostics.find((d) => d.code === 'plan.pin.stale_catalog');
    expect(diagnostic?.alternative).toContain(HOST.catalogDigest);
  });

  it('refuses a catalog exported from another contract', () => {
    const contract = {
      ...HOST.contract,
      permissions: { ...HOST.contract.permissions, 'x.y': { description: 'x' } },
    };
    const result = check(() => undefined, { contract });
    expect(codes(result)).toContain('plan.pin.catalog_contract_mismatch ');
  });

  it('explains an unavailable capability with the authorable alternatives', () => {
    const result = check((plan) => {
      const page = plan.pages['list'];
      if (page) resourceView(page).source = { resource: 'reports.revenue', input: {} };
    });
    const diagnostic = result.diagnostics.find((d) => d.code === 'plan.capability.unavailable');
    expect(diagnostic).toMatchObject({
      pointer: '/pages/list/view/source/resource',
      severity: 'error',
    });
    expect(diagnostic?.message).toContain('not authorable');
    expect(diagnostic?.alternative).toBe(
      'Read one of the resources this surface offers: `jobs.list`, `jobs.get`.',
    );
    const missing = check((plan) => {
      const page = plan.pages['list'];
      if (page) page.surface = 'nope.page';
    });
    expect(codes(missing)).toContain('plan.capability.unavailable /pages/list/surface');
    expect(missing.diagnostics[0]?.alternative).toBe(
      'Use an authorable page surface: `custom.page`.',
    );
    // Reported once: a context binding is not checked again against a missing surface.
    const cascade = check((plan) => {
      const page = plan.pages['summary'];
      if (page) page.surface = 'nope.page';
    });
    expect(codes(cascade)).toEqual(['plan.capability.unavailable /pages/summary/surface']);
  });

  it('refuses navigation where the surface has none, and on pages that need context', () => {
    const bare = check((plan) => {
      const page = plan.pages['list'];
      if (page) page.surface = 'bare.page';
    });
    expect(codes(bare)).toContain('plan.navigation.unsupported /pages/list/navigation');
    const needsContext = check((plan) => {
      const page = plan.pages['summary'];
      if (page) page.navigation = { label: 'Summary', order: 1 };
    });
    expect(codes(needsContext)).toContain(
      'plan.navigation.requires_context /pages/summary/navigation',
    );
  });

  it('refuses unsupported context, unknown fields, wrong types and the wrong direction', () => {
    const result = check((plan) => {
      const list = plan.pages['list'];
      const summary = plan.pages['summary'];
      if (!list || !summary) return;
      resourceView(list).source.input = {
        status: { const: 'cancelled' },
        limit: { const: 'ten' },
        owner: { const: 'me' },
        sort: { field: 'title' },
      };
      resourceView(list).fields = [
        { label: 'Job', value: { field: 'name' } },
        { label: 'Tags', value: { field: 'tags' } },
        { label: 'Tenant', value: { context: 'tenantId' } },
      ];
      resourceView(summary).source.input = { jobId: { context: 'count' } };
    });
    expect(codes(result)).toEqual(
      expect.arrayContaining([
        'plan.binding.type_mismatch /pages/list/view/source/input/status',
        'plan.binding.type_mismatch /pages/list/view/source/input/limit',
        'plan.binding.unknown_field /pages/list/view/source/input/owner',
        'plan.binding.unknown_field /pages/list/view/source/input/sort',
        'plan.binding.unknown_field /pages/list/view/fields/0/value/field',
        'plan.binding.type_mismatch /pages/list/view/fields/1/value',
        'plan.context.unsupported /pages/list/view/fields/2/value/context',
        'plan.binding.type_mismatch /pages/summary/view/source/input/jobId',
      ]),
    );
    const direction = check((plan) => {
      const list = plan.pages['list'];
      if (list) resourceView(list).source.input = { status: { field: 'title' } };
    });
    expect(codes(direction)).toContain(
      'plan.binding.direction /pages/list/view/source/input/status',
    );
    const context = check((plan) => {
      const summary = plan.pages['summary'];
      if (summary) resourceView(summary).source.input = { jobId: { context: 'customerId' } };
    });
    const unsupported = context.diagnostics.find((d) => d.code === 'plan.context.unsupported');
    expect(unsupported?.alternative).toBe(
      'Use one of its context fields: `count`, `jobId`, or a literal.',
    );
  });

  it('refuses a missing required input and list/detail shape errors', () => {
    const result = check((plan) => {
      const list = plan.pages['list'];
      const summary = plan.pages['summary'];
      if (!list || !summary) return;
      resourceView(summary).source.input = {};
      delete resourceView(list).items;
      resourceView(summary).items = 'items';
    });
    expect(codes(result)).toEqual(
      expect.arrayContaining([
        'plan.binding.missing_required /pages/summary/view/source/input',
        'plan.view.items /pages/list/view',
        'plan.view.items /pages/summary/view/items',
      ]),
    );
    const notArray = check((plan) => {
      const list = plan.pages['list'];
      if (list) resourceView(list).items = 'total';
    });
    expect(codes(notArray)).toContain('plan.binding.type_mismatch /pages/list/view/items');
  });

  it('checks permissions against what the plan uses and the contract declares', () => {
    const missing = check((plan) => {
      plan.permissions = [];
    });
    expect(codes(missing)).toContain('plan.permission.missing /pages/list/surface');
    const extra = check((plan) => {
      plan.permissions = ['jobs.read', 'reports.read', 'admin.everything'];
    });
    expect(codes(extra)).toEqual(
      expect.arrayContaining([
        'plan.permission.unused /permissions/1',
        'plan.permission.unknown /permissions/2',
      ]),
    );
    expect(extra.diagnostics.find((d) => d.code === 'plan.permission.unused')?.severity).toBe(
      'warning',
    );
  });

  it('asks a page on a surface without permissions only for what it reads', () => {
    // A surface's own permissions are what every page there needs; each read brings its own
    // (the runtime checks each page read's resource permissions against the installation).
    const catalog = structuredClone(HOST.catalog);
    const surface = catalog.capabilities['pageSurface:custom.page'];
    if (surface) surface.permissions = [];
    const pins = { catalog: digestJson(catalog), contract: HOST.contractDigest };
    const reads = check(
      (plan) => {
        plan.pins = pins;
      },
      { catalog },
    );
    expect(reads.ok).toBe(true);
    const missing = check(
      (plan) => {
        plan.pins = pins;
        plan.permissions = [];
      },
      { catalog },
    );
    expect(codes(missing)).toEqual(
      expect.arrayContaining(['plan.permission.missing /pages/list/view/source/resource']),
    );
    expect(codes(missing)).not.toContain('plan.permission.missing /pages/list/surface');
  });

  it('refuses two pages with one slug and a schema-invalid plan', () => {
    const conflict = check((plan) => {
      const summary = plan.pages['summary'];
      if (summary) summary.slug = 'scheduled-jobs';
    });
    expect(codes(conflict)).toContain('plan.page.slug_conflict /pages/summary/slug');
    const invalid = check((plan) => {
      (plan as { planVersion: number }).planVersion = 2;
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.diagnostics[0]?.code).toBe('plan.schema');
    expect(invalid.plan).toBeUndefined();
  });

  it('gives every diagnostic a stable code, a pointer and an alternative', () => {
    const result = check((plan) => {
      plan.pins.catalog = `sha256:${'1'.repeat(64)}`;
      plan.permissions = ['admin.everything'];
      const list = plan.pages['list'];
      if (list)
        resourceView(list).source = { resource: 'reports.revenue', input: { x: { const: 1 } } };
    });
    for (const diagnostic of result.diagnostics) {
      expect(diagnostic.code).toMatch(/^plan\.[a-z_.]+$/);
      expect(diagnostic.pointer).toMatch(/^(\/[^/]+)*$/);
      expect(diagnostic.alternative.length).toBeGreaterThan(10);
    }
  });

  it('does not depend on feature names', () => {
    const renamed = check((plan) => {
      plan.feature.id = 'anything-else';
    });
    expect(codes(renamed)).toEqual(codes(check()));
  });
});
