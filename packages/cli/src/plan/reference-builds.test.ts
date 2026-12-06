// `eachform plan build` on the reference app's committed catalog, contract and plans: what it
// prints and writes is what `eachform feature push` packs (`buildSourceBundle`), for guard plans
// (ADR-0022), plans with pages and guards (ADR-0026) and page plans lowered in memory (ADR-0024).
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { checkPlan, lowerPlan, loweredSource } from '@eachform/authoring/plan';
import { digestJson, validateValue } from '@eachform/protocol';
import type { CapabilityCatalog, FeaturePlan } from '@eachform/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CommandIo } from '../commands.ts';
import { buildSourceBundle } from '../source-bundle.ts';
import { planBuild } from './commands.ts';

const eachform = new URL('../../../../apps/reference-field-service/eachform/', import.meta.url);
const path = (relative: string): string => new URL(relative, eachform).pathname;
const readJson = (relative: string): unknown => JSON.parse(readFileSync(path(relative), 'utf8'));

const CATALOG = 'contracts/fieldservice.catalog.json';
const CONTRACT = 'contracts/fieldservice.contract.json';
function loadCatalog(): CapabilityCatalog {
  const value = readJson(CATALOG);
  validateValue('capability-catalog', value);
  return value;
}
const catalog = loadCatalog();
const contract = readJson(CONTRACT);

function mixedPlan(): FeaturePlan {
  const value = readJson('plans/compliance/installation-compliance.plan.json');
  validateValue('feature-plan', value);
  return value;
}

/** The same plan without its guards: what the page lowering alone makes of it. */
function pagesOnly(plan: FeaturePlan): FeaturePlan {
  const { guards: _guards, ...rest } = structuredClone(plan);
  return rest;
}

/** A command's output, collected. */
function collect(lines: string[] = []): CommandIo {
  return {
    stdout: (line) => lines.push(line),
    stderr: () => undefined,
    sleep: async () => undefined,
    now: () => 0,
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'eachform-reference-build-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('eachform plan build with guards', () => {
  it('prints the source digest that feature push records for the written directory', async () => {
    const lines: string[] = [];
    await planBuild(collect(lines), {
      plan: path('plans/guards/installation-compliance.plan.json'),
      catalog: path(CATALOG),
      contract: path(CONTRACT),
      out: dir,
      acceptance: path('plans/guards/installation-compliance.acceptance.json'),
    });
    const packed = buildSourceBundle(dir);
    expect(lines).toContain(
      `source ${packed.sourceDigest} (eachform feature push ${dir}, then build)`,
    );
    expect(packed.skipped).toEqual([]);
    expect(Object.keys(packed.bundle.files).toSorted()).toEqual([
      'feature.json',
      'hooks/job-before-complete.ts',
      'tests/acceptance.json',
    ]);
    expect(await readFile(join(dir, 'hooks/job-before-complete.ts'), 'utf8')).toContain(
      'defineRuleGuard(',
    );
  });

  it('refuses acceptance cases for a page plan', async () => {
    await expect(
      planBuild(collect(), {
        plan: path('plans/scheduled-jobs.plan.json'),
        catalog: path(CATALOG),
        contract: path(CONTRACT),
        out: dir,
        acceptance: path('plans/guards/installation-compliance.acceptance.json'),
      }),
    ).rejects.toThrow('--acceptance is for plans with guards');
  });
});

describe('eachform plan build with pages and guards', () => {
  it('prints the page and storage digests and the source digest feature push records', async () => {
    const lines: string[] = [];
    await planBuild(collect(lines), {
      plan: path('plans/compliance/installation-compliance.plan.json'),
      catalog: path(CATALOG),
      contract: path(CONTRACT),
      out: dir,
    });
    const declared = lowerPlan(pagesOnly(mixedPlan()), catalog);
    for (const [id, page] of Object.entries(declared.manifest.pages ?? {})) {
      expect(lines).toContain(`page ${id} ${page?.ui.digest ?? ''}`);
    }
    expect(lines).toContain(`storage ${declared.manifest.storage?.digest ?? ''}`);
    const packed = buildSourceBundle(dir);
    expect(packed.skipped).toEqual([]);
    expect(lines).toContain(
      `source ${packed.sourceDigest} (eachform feature push ${dir}, then build)`,
    );
  });
});

describe('eachform plan build with a layout and guards', () => {
  it('writes the layout beside the guard and prints its digest', async () => {
    const guards = readJson('plans/guards/installation-compliance.plan.json');
    validateValue('feature-plan', guards);
    const plan: FeaturePlan = {
      ...guards,
      feature: { id: 'guarded-layout', version: '1.0.0' },
      permissions: ['jobs.read'],
      regions: {
        'job.details.main': {
          layout: [{ cells: [{ block: 'jobPhotos' }] }, { cells: [{ block: 'jobChecklist' }] }],
        },
      },
    };
    const planPath = join(dir, 'plan.json');
    await writeFile(planPath, JSON.stringify(plan), 'utf8');
    const out = join(dir, 'out');
    const lines: string[] = [];
    await planBuild(collect(lines), {
      plan: planPath,
      catalog: path(CATALOG),
      contract: path(CONTRACT),
      out,
    });
    const { guards: _guards, ...layoutOnly } = plan;
    const declared = lowerPlan(layoutOnly, catalog);
    const layout = declared.manifest.ui['job.details.main'];
    expect(lines).toContain(`ui job.details.main ${layout?.digest ?? ''}`);
    const packed = buildSourceBundle(out);
    expect(packed.skipped).toEqual([]);
    expect(Object.keys(packed.bundle.files).toSorted()).toEqual([
      'feature.json',
      'hooks/job-before-complete.ts',
      'regions/job-details-main.json',
    ]);
    expect(lines).toContain(
      `source ${packed.sourceDigest} (eachform feature push ${out}, then build)`,
    );
  });
});

describe('a lowered plan as a source bundle', () => {
  it('is byte for byte what feature push packs from the plan build output', async () => {
    const check = checkPlan({
      plan: readJson('plans/equipment-management.plan.json'),
      catalog,
      contract,
    });
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checkPlan validated it
    const lowered = lowerPlan(check.plan as FeaturePlan, catalog);
    await Promise.all(
      lowered.files.map((file) => mkdir(dirname(join(dir, file.path)), { recursive: true })),
    );
    await Promise.all(
      lowered.files.map((file) => writeFile(join(dir, file.path), file.text, 'utf8')),
    );
    const pushed = buildSourceBundle(dir);
    const source = loweredSource(lowered);
    expect(source.bundle).toEqual(pushed.bundle);
    expect(source.sourceDigest).toBe(digestJson(pushed.bundle));
  });
});
