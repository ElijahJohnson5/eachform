// Steps of the guarded-layout suite (ADR-0031, ADR-0022): the provider's plans (a layout with the
// completion guard, and a second layout of the job page, later replaced by a guard alone), each
// built with the real CLI and published the provider way (plan build, provider suite, feature
// push, isolated build, approval), and the Console pages where a provider installs and rolls back.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

import { digestJson } from '@eachform/protocol';
import type { FeaturePlan, PlanRegion } from '@eachform/protocol';
import type { Browser, Locator, Page } from 'playwright';

import {
  capture,
  ENVIRONMENT,
  APP,
  MANAGEMENT_PASSWORD,
  MANAGEMENT_USERS,
  ORG,
  REPO,
  SUITES,
  TRUST_ROOT,
} from '../managed/stack.ts';
import { APP_ENV, eachform, isObject, stack } from '../studio-draft-publish/stack.ts';

export const SUITE = {
  name: 'studio-region-guards',
  database: 'eachform_control_e2e_studio_region_guards',
};
const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
const STATE = `${REPO}target/e2e-managed-${SUITE.name}`;
const ENV_PATH = `/orgs/${ORG}/apps/${APP}/environments/${ENVIRONMENT}`;
export const REGION = 'job.details.main';

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

const pins = {
  catalog: digestJson(readJson(`${FIELDOPS}/contracts/fieldservice.catalog.json`)),
  contract: digestJson(readJson(`${FIELDOPS}/contracts/fieldservice.contract.json`)),
};

/** The plan-built completion guard's rules (supervisor approval over $5,000, ADR-0022). */
function completionGuards(): NonNullable<FeaturePlan['guards']> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the committed, checked plan
  const guardPlan = readJson(
    `${FIELDOPS}/plans/guards/installation-compliance.plan.json`,
  ) as FeaturePlan;
  if (guardPlan.guards === undefined) throw new Error('the guard plan has no guards');
  return guardPlan.guards;
}

/** Photos first, then the checklist; the summary hidden. */
const PHOTOS_FIRST: PlanRegion = {
  layout: [{ cells: [{ block: 'jobPhotos' }] }, { cells: [{ block: 'jobChecklist' }] }],
};

/** Photos, then the summary; the checklist hidden. */
const PHOTO_REVIEW: PlanRegion = {
  layout: [{ cells: [{ block: 'jobPhotos' }] }, { cells: [{ block: 'jobSummary' }] }],
};

function plan(id: string, version: string, rest: Partial<FeaturePlan>): FeaturePlan {
  return {
    planVersion: 1,
    feature: { id, version },
    pins,
    permissions: [],
    pages: {},
    ...rest,
  };
}

/** One feature, one plan: the job page rearranged AND completion guarded. */
export const GUARDED_LAYOUT = plan('compliance-layout', '1.0.0', {
  permissions: ['jobs.read'],
  regions: { [REGION]: PHOTOS_FIRST },
  guards: completionGuards(),
});
/** Another layout of the same page (the page has one at a time). */
export const PHOTO_REVIEW_1 = plan('photo-review', '1.0.0', {
  permissions: ['jobs.read'],
  regions: { [REGION]: PHOTO_REVIEW },
});
/** The same feature's next version: a guard alone, no layout. */
export const PHOTO_REVIEW_2 = plan('photo-review', '2.0.0', { guards: completionGuards() });

/** An approved revision and the build that made it. */
export interface Published {
  readonly artifact: string;
  readonly build: string;
}

/**
 * Publishes `value` the provider way: `eachform plan build`, the provider suite when it has
 * guards (approval needs its evidence), feature push, the isolated build and approval. Returns
 * the approved artifact and its build.
 */
export async function publish(value: FeaturePlan): Promise<Published> {
  const name = `${value.feature.id}-${value.feature.version}`;
  mkdirSync(`${STATE}/plans`, { recursive: true });
  const path = `${STATE}/plans/${name}.plan.json`;
  writeFileSync(path, JSON.stringify(value, null, 2));
  const out = `${STATE}/bundles/${name}`;
  const built = await capture(
    process.execPath,
    [
      '--conditions=@eachform/source',
      `${REPO}packages/cli/src/bin.ts`,
      'plan',
      'build',
      path,
      '--catalog',
      `${FIELDOPS}/contracts/fieldservice.catalog.json`,
      '--contract',
      `${FIELDOPS}/contracts/fieldservice.contract.json`,
      '--out',
      out,
    ],
    { PATH: process.env['PATH'] ?? '' },
  );
  if (built.code !== 0)
    throw new Error(`plan build exited ${built.code}:\n${built.stdout}${built.stderr}`);
  if (value.guards !== undefined) {
    await eachform(
      'publisher',
      'suite',
      'push',
      SUITES[5000],
      '--app',
      APP,
      '--feature',
      value.feature.id,
    );
  }
  const draft = await eachform('engineer', 'feature', 'push', out, '--app', APP);
  const build = await eachform(
    'engineer',
    'build',
    'start',
    ...APP_ENV,
    '--feature',
    value.feature.id,
    '--revision',
    String(draft['revision']),
    '--wait',
  );
  if (build['state'] !== 'succeeded') throw new Error(`build ${JSON.stringify(build)}`);
  const artifact = String(build['artifactDigest']);
  await eachform(
    'publisher',
    'release',
    'approve',
    String(build['id']),
    '--digest',
    artifact,
    '--trust-root',
    TRUST_ROOT,
  );
  return { artifact, build: String(build['id']) };
}

/**
 * Offers a published revision to Studio (so an organization that ran the feature sees its
 * History there), with synthetic preview data: the provider's sample jobs, no records.
 */
export async function offer(feature: string, published: Published): Promise<void> {
  const sample = readJson(`${FIELDOPS}/previews/equipment-management.preview.json`);
  if (!isObject(sample)) throw new Error('no preview fixtures');
  const { records: _records, ...rest } = sample;
  const path = `${STATE}/plans/${feature}.preview.json`;
  writeFileSync(path, JSON.stringify({ ...rest, feature }, null, 2));
  await eachform(
    'engineer',
    'studio',
    'offer',
    published.build,
    ...APP_ENV,
    '--digest',
    published.artifact,
    '--fixtures',
    path,
  );
}

/** `eachform install` as the provider: the arguments, for {@link install} and refusals. */
export function installArgs(
  tenant: string,
  feature: string,
  artifact: string,
  grants: readonly string[],
): string[] {
  return [
    'install',
    tenant,
    feature,
    ...APP_ENV,
    '--artifact',
    artifact,
    ...grants.flatMap((grant) => ['--grant', grant]),
  ];
}

export async function install(
  tenant: string,
  feature: string,
  artifact: string,
  grants: readonly string[] = [],
): Promise<void> {
  await eachform('publisher', ...installArgs(tenant, feature, artifact, grants));
}

/** The Console's installations page, signed in as the owner (close its context after). */
export async function consoleInstallations(browser: Browser): Promise<Page> {
  const context = await browser.newContext({ baseURL: stack().managementUrl });
  const owner = await context.newPage();
  await owner.setViewportSize({ width: 1440, height: 960 });
  await owner.goto('/login');
  await owner.getByLabel('Email').fill(MANAGEMENT_USERS.owner);
  await owner.getByLabel('Password').fill(MANAGEMENT_PASSWORD);
  await owner.getByRole('button', { name: 'Sign in' }).click();
  await owner.waitForURL('**/dashboard');
  await owner.goto(`${ENV_PATH}/installations`);
  await owner.getByRole('table').waitFor();
  return owner;
}

/** The Console's cell for `tenant` and the feature whose column reads `featureName`. */
export async function consoleCell(
  page: Page,
  tenant: string,
  featureName: string,
): Promise<Locator> {
  const table = page.getByRole('table');
  const headers = await table.locator('thead th').allTextContents();
  const column = headers.findIndex((text) => text.startsWith(featureName));
  if (column < 1) throw new Error(`no column for ${featureName}: ${JSON.stringify(headers)}`);
  const row = table.locator('tbody tr').filter({ hasText: tenant });
  // The row's first cell is its header (the tenant), so data cells count from 1.
  return row.locator('td').nth(column - 1);
}
