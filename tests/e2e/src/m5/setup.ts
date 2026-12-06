// The provider's one-time setup before the M5′ freeze, as FieldOps would do it once: register
// and activate the contract with its catalog, choose the Recommended publish policy with
// jobs.addInternalNote switched to "Tenants can use without review" (the plan's §6.3 worked
// example; jobs.recordInspection stays reviewed), and build and approve the job-page reshape
// (job-workbench: a layout plan built into a signed artifact, ADR-0031) without installing it.
// After this, nothing about the host, policy, catalog or engine changes until the run ends.
import { mkdirSync, writeFileSync } from 'node:fs';

import { REPO, TRUST_ROOT } from '../managed/stack.ts';
import { writeFixtureBundles } from '../regions/fixture.ts';
import type { Cli } from './stack.ts';
import { APP_ENV, isObject, nextGeneration, prop } from './stack.ts';

const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
export const CONTRACT_FILE = `${FIELDOPS}/contracts/fieldservice.contract.json`;
export const CATALOG_FILE = `${FIELDOPS}/contracts/fieldservice.catalog.json`;
/** The actions FieldOps lets tenants use without review for the run. */
export const NO_REVIEW_ACTIONS = ['jobs.addInternalNote'] as const;
export const RESHAPE_FEATURE = 'job-workbench';

export interface ProviderSetup {
  readonly contract: string;
  readonly catalog: string;
  readonly policy: {
    readonly preset: string;
    readonly revision: number;
    readonly digest: string;
    readonly noReviewActions: readonly string[];
  };
  readonly reshape: { readonly buildId: string; readonly artifact: string };
}

/** Recommended, with exactly the run's no-review actions. */
async function choosePolicy(cli: Cli, dir: string): Promise<ProviderSetup['policy']> {
  await cli('publisher', 'policy', 'preset', 'recommended', ...APP_ENV);
  const shown = await cli('publisher', 'policy', 'show', ...APP_ENV);
  const policy = prop(shown, 'policy');
  const rules = prop(policy, 'rules');
  if (!isObject(policy) || !Array.isArray(rules))
    throw new Error(`policy show: ${JSON.stringify(shown)}`);
  const edited = {
    ...policy,
    // oxlint-disable-next-line oxc/no-map-spread -- a new policy document, the shown one stays as is
    rules: rules.map((rule: unknown) =>
      prop(rule, 'id') === 'no-review-actions' && isObject(rule)
        ? {
            ...rule,
            when: {
              ...(isObject(rule['when']) ? rule['when'] : {}),
              action: [...NO_REVIEW_ACTIONS],
            },
          }
        : rule,
    ),
  };
  mkdirSync(dir, { recursive: true });
  const file = `${dir}/recommended.policy.json`;
  writeFileSync(file, `${JSON.stringify(edited, null, 2)}\n`);
  await cli('publisher', 'policy', 'set', file, ...APP_ENV);
  const after = await cli('publisher', 'policy', 'show', ...APP_ENV);
  const listed = prop(after, 'policy', 'rules');
  const actions = Array.isArray(listed)
    ? listed.find((rule) => prop(rule, 'id') === 'no-review-actions')
    : undefined;
  const switchedOn = prop(actions, 'when', 'action');
  return {
    preset: String(prop(after, 'policy', 'preset')),
    revision: Number(prop(after, 'revision') ?? 0),
    digest: String(prop(after, 'digest')),
    noReviewActions: Array.isArray(switchedOn) ? switchedOn.map(String) : [],
  };
}

/** Builds and approves the reshape fixture through the managed path (not installed). */
async function publishReshape(cli: Cli, dir: string): Promise<ProviderSetup['reshape']> {
  await writeFixtureBundles(dir);
  const draft = await cli(
    'engineer',
    'feature',
    'push',
    `${dir}/features/${RESHAPE_FEATURE}`,
    '--app',
    'fieldservice',
  );
  const build = await cli(
    'engineer',
    'build',
    'start',
    ...APP_ENV,
    '--feature',
    RESHAPE_FEATURE,
    '--revision',
    String(draft['revision']),
    '--wait',
  );
  if (build['state'] !== 'succeeded') throw new Error(`reshape build: ${JSON.stringify(build)}`);
  const artifact = String(build['artifactDigest']);
  await cli(
    'publisher',
    'release',
    'approve',
    String(build['id']),
    '--digest',
    artifact,
    '--trust-root',
    TRUST_ROOT,
  );
  return { buildId: String(build['id']), artifact };
}

/** Everything FieldOps does once before the freeze. */
export async function providerSetup(
  cli: Cli,
  runtimeUrl: string,
  dir: string,
): Promise<ProviderSetup> {
  const registered = await cli(
    'engineer',
    'contracts',
    'push',
    CONTRACT_FILE,
    ...APP_ENV,
    '--catalog',
    CATALOG_FILE,
  );
  const contract = String(registered['digest']);
  await cli('publisher', 'contracts', 'activate', contract, ...APP_ENV);
  await nextGeneration(runtimeUrl, 0);
  const policy = await choosePolicy(cli, dir);
  const reshape = await publishReshape(cli, `${dir}/reshape`);
  return { contract, catalog: String(prop(registered, 'catalog', 'digest')), policy, reshape };
}

/** Installs the reshape fixture for tenant A (a provider action, recorded as such). */
export async function installReshape(cli: Cli, artifact: string): Promise<void> {
  await cli(
    'publisher',
    'install',
    'tenant-a',
    RESHAPE_FEATURE,
    ...APP_ENV,
    '--artifact',
    artifact,
    '--grant',
    'jobs.read',
    '--collection',
    'equipment',
    // The layout lists the job's equipment through the region's access class.
    '--operations',
    'equipment=list,read',
  );
}

/** Disables the reshape for tenant A: the job page falls back to the host's default. */
export async function disableReshape(cli: Cli): Promise<void> {
  await cli(
    'publisher',
    'disable',
    RESHAPE_FEATURE,
    ...APP_ENV,
    '--tenant',
    'tenant-a',
    '--reason',
    'M5 reshape fallback check',
    '--yes',
  );
}
