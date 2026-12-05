// Steps of the pre-M5 Installation Compliance suite (ADR-0026): one plan with pages and a guard,
// built with the real CLI into one mixed artifact, gated on provider evidence, published through
// Studio and rolled out with slice 4's coordinated activation (ADR-0021). The rollout steps are
// slice 4's (src/guard-rollout/steps.ts); this adds the Studio connection, the plan build, the
// provider's evidence and approval commands, the rollout reports, and the feature's pages.
import { randomBytes } from 'node:crypto';

import type { Browser } from 'playwright';

import { getPool } from '../../../../apps/reference-field-service/src/server/db/client.ts';
import { stack } from '../guard-rollout/stack.ts';
import { APP_ENV, eachform, FEATURE, prop } from '../guard-rollout/steps.ts';
import { call } from '../harness.ts';
import {
  capture,
  ENVIRONMENT,
  type ManagedStack,
  MANAGEMENT_PASSWORD,
  MANAGEMENT_USERS,
  ORG,
  REPO,
  type RunResult,
  TRUST_ROOT,
} from '../managed/stack.ts';

const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
const RELAY = '/api/eachform/studio';
export const PREVIEW = `${FIELDOPS}/previews/installation-compliance.preview.json`;

/** The two revisions: the $5,000 rule (C5, 3.0.0) and the refined $2,500 rule (C2, 3.1.0). */
export const PLANS = {
  c5: {
    plan: `${FIELDOPS}/plans/compliance/installation-compliance.plan.json`,
    acceptance: `${FIELDOPS}/plans/guards/installation-compliance.acceptance.json`,
  },
  c2: {
    plan: `${FIELDOPS}/plans/compliance/installation-compliance-2500.plan.json`,
    acceptance: `${FIELDOPS}/plans/guards/installation-compliance-2500.acceptance.json`,
  },
} as const;

/** Issues the Studio broker and opts tenants in, in the provider Console, as the owner would. */
export async function connectStudio(
  browser: Browser,
  managed: ManagedStack,
  tenants: readonly string[],
): Promise<string> {
  const context = await browser.newContext({ baseURL: managed.managementUrl });
  const owner = await context.newPage();
  await owner.goto('/login');
  await owner.getByLabel('Email').fill(MANAGEMENT_USERS.owner);
  await owner.getByLabel('Password').fill(MANAGEMENT_PASSWORD);
  await owner.getByRole('button', { name: 'Sign in' }).click();
  await owner.waitForURL('**/dashboard');
  const envPath = `/orgs/${ORG}/apps/fieldservice/environments/${ENVIRONMENT}`;
  await owner.goto(`${envPath}/credentials`);
  await owner.getByLabel('Name').fill('fieldops-studio');
  await owner.getByLabel('Issue a Studio broker credential').check();
  // The app's rollout steps report themselves to the Console with it (E1-c3).
  await owner.getByLabel(/Let the broker report this app.s guard rollouts/).check();
  await owner.getByRole('button', { name: 'Issue credential' }).click();
  const token = owner.getByLabel('credential', { exact: true });
  await token.waitFor();
  const issued = (await token.textContent())?.trim() ?? '';
  for (const tenant of tenants) {
    // oxlint-disable-next-line no-await-in-loop -- one Console page, one tenant at a time
    await owner.goto(envPath);
    const item = owner
      .getByRole('listitem')
      .filter({ has: owner.locator('code').getByText(tenant, { exact: true }) });
    // oxlint-disable-next-line no-await-in-loop -- as above
    await item.getByRole('button', { name: 'Enable Studio' }).click();
    // oxlint-disable-next-line no-await-in-loop -- as above
    await item.getByRole('button', { name: 'Disable Studio' }).waitFor();
  }
  await context.close();
  return issued;
}

/** What `eachform plan build` printed for the mixed plan. */
export interface BuiltPlan {
  readonly dir: string;
  readonly plan: string;
  readonly rules: string;
  readonly pages: Readonly<Record<string, string>>;
  readonly storage: string;
  readonly source: string;
}

const line = (stdout: string, pattern: RegExp): string => {
  const found = pattern.exec(stdout)?.[1];
  if (found === undefined) throw new Error(`plan build printed no ${pattern.source}:\n${stdout}`);
  return found;
};

/** `eachform plan build <plan> --acceptance <author cases> --out <dir>` with the real CLI. */
export async function buildPlan(revision: keyof typeof PLANS, dir: string): Promise<BuiltPlan> {
  const result = await capture(
    process.execPath,
    [
      '--conditions=@eachform/source',
      `${REPO}packages/cli/src/bin.ts`,
      'plan',
      'build',
      PLANS[revision].plan,
      '--catalog',
      `${FIELDOPS}/contracts/fieldservice.catalog.json`,
      '--contract',
      `${FIELDOPS}/contracts/fieldservice.contract.json`,
      '--acceptance',
      PLANS[revision].acceptance,
      '--out',
      dir,
    ],
    { PATH: process.env['PATH'] ?? '' },
  );
  if (result.code !== 0) {
    throw new Error(`plan build exited ${result.code}:\n${result.stdout}${result.stderr}`);
  }
  const pages: Record<string, string> = {};
  for (const match of result.stdout.matchAll(/^page ([a-z0-9-]+) (sha256:[0-9a-f]{64})$/gm)) {
    pages[match[1] ?? ''] = match[2] ?? '';
  }
  return {
    dir,
    plan: line(result.stdout, /^plan (sha256:[0-9a-f]{64})$/m),
    rules: line(result.stdout, /^rules job\.beforeComplete (sha256:[0-9a-f]{64})$/m),
    pages,
    storage: line(result.stdout, /^storage (sha256:[0-9a-f]{64})$/m),
    source: line(result.stdout, /^source (sha256:[0-9a-f]{64}) /m),
  };
}

/** One isolated build of the plan's bundle (pushed as built); not approved. */
export interface Built {
  readonly id: string;
  readonly artifact: string;
  readonly report: unknown;
}

export async function build(built: BuiltPlan): Promise<Built> {
  const draft = await eachform('engineer', 'feature', 'push', built.dir, '--app', 'fieldservice');
  if (draft['sourceDigest'] !== built.source) {
    throw new Error(`pushed source ${String(draft['sourceDigest'])}, plan build ${built.source}`);
  }
  const started = await eachform(
    'engineer',
    'build',
    'start',
    ...APP_ENV,
    '--feature',
    FEATURE,
    '--revision',
    String(draft['revision']),
    '--wait',
  );
  if (started['state'] !== 'succeeded') throw new Error(`build ${JSON.stringify(started)}`);
  const id = String(started['id']);
  const status = await eachform('engineer', 'build', 'status', id);
  return { id, artifact: String(started['artifactDigest']), report: prop(status, 'report') };
}

/** `suite push <suites/…>` as the publisher. */
export async function pushSuite(path: string): Promise<{ revision: number; digest: string }> {
  const suite = await eachform(
    'publisher',
    'suite',
    'push',
    path,
    '--app',
    'fieldservice',
    '--feature',
    FEATURE,
  );
  return { revision: Number(suite['revision']), digest: String(suite['digest']) };
}

/** `evidence show <build>`. */
export async function evidenceOf(buildId: string): Promise<{
  evidence: readonly Record<string, unknown>[];
  approval: Record<string, unknown> | null;
}> {
  const shown = await eachform('publisher', 'evidence', 'show', buildId);
  const evidence = prop(shown, 'evidence');
  const approval = prop(shown, 'approval');
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the evidence view
    evidence: (Array.isArray(evidence) ? evidence : []) as Record<string, unknown>[],
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the approval view
    approval: (approval ?? null) as Record<string, unknown> | null,
  };
}

/** `release approve` exactly as given; the raw result (a refusal is not an exception). */
export function releaseApprove(
  buildId: string,
  artifact: string,
  ...evidence: string[]
): Promise<RunResult> {
  return stack().managed.cli('publisher', [
    'release',
    'approve',
    buildId,
    '--digest',
    artifact,
    '--trust-root',
    TRUST_ROOT,
    ...evidence.flatMap((digest) => ['--evidence', digest]),
  ]);
}

/**
 * A provider's approval of a Studio request exactly as given (`reviews approve` pinned to the
 * digests, ADR-0027; `--yes`: no terminal); the raw result.
 */
export function publicationApprove(
  id: string,
  artifact: string,
  binding: string,
  ...evidence: string[]
): Promise<RunResult> {
  return stack().managed.cli('publisher', [
    'reviews',
    'approve',
    id,
    ...APP_ENV,
    '--yes',
    '--digest',
    artifact,
    '--binding',
    binding,
    ...evidence.flatMap((digest) => ['--evidence', digest]),
  ]);
}

/** The refusal line of a refused CLI call (`error: …`), verbatim. */
export function refusalOf(result: RunResult): string {
  if (result.code !== 1) {
    throw new Error(`expected a refusal, got ${result.code}:\n${result.stdout}${result.stderr}`);
  }
  // The CLI may print `note:` lines (a deprecated alias) before the refusal, and with `--json`
  // the refusal is an error envelope whose message reads `refused: <reason> (<code>)`.
  const first = result.stderr.split('\n').find((text) => !text.startsWith('note: ')) ?? '';
  try {
    const message = prop(prop(JSON.parse(first), 'error'), 'message');
    if (typeof message === 'string') return message.replace(/^refused: /, '');
  } catch {
    // Not JSON: the plain `error: …` line.
  }
  return first.replace(/^error: /, '');
}

/** The capability catalog registered with the contract, which offers pin (ADR-0027). */
let catalog = '';

export function useCatalog(digest: string): void {
  catalog = digest;
}

/** Offers a build to the environment's Studio tenants with the committed preview data. */
export async function offer(built: Built): Promise<string> {
  const offered = await eachform(
    'engineer',
    'studio',
    'offer',
    built.id,
    ...APP_ENV,
    '--digest',
    built.artifact,
    '--fixtures',
    PREVIEW,
    ...(catalog === '' ? [] : ['--catalog-digest', catalog]),
  );
  return String(offered['id']);
}

function browserHeaders(cookie: string): Record<string, string> {
  return {
    cookie,
    origin: stack().managed.appUrl,
    'sec-fetch-site': 'same-origin',
    'x-eachform-request': '1',
  };
}

/** A browser-shaped request to the app's Studio relay. */
export function relay(cookie: string, method: 'GET' | 'POST', operation: string, body?: unknown) {
  return call(method, `${RELAY}/${operation}`, {
    base: stack().managed.appUrl,
    headers: browserHeaders(cookie),
    ...(body === undefined ? {} : { body }),
  });
}

/** Previews an offer and requests it, as the tenant's admin; the request's view. */
export async function requestPublication(
  cookie: string,
  offerId: string,
): Promise<Record<string, unknown>> {
  const preview = await relay(cookie, 'GET', `offers/${offerId}/preview`);
  if (preview.status !== 200) throw new Error(`preview answered ${preview.text}`);
  const binding = String(prop(prop(preview.body, 'binding'), 'digest'));
  const asked = await relay(cookie, 'POST', `offers/${offerId}/publication`, {
    bindingDigest: binding,
  });
  if (asked.status !== 201) throw new Error(`publication request answered ${asked.text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a publication view
  return { ...(asked.body as Record<string, unknown>), bindingDigest: binding };
}

/** The tenant's view of publication request `id`. */
export async function publication(cookie: string, id: string): Promise<Record<string, unknown>> {
  const shown = await relay(cookie, 'GET', `publications/${id}`);
  if (shown.status !== 200) throw new Error(`publication answered ${shown.text}`);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a publication view
  return shown.body as Record<string, unknown>;
}

/** Tenant A's enforcement row with its candidate, as the operator's report reads it. */
async function enforcementRow(): Promise<{
  state: string;
  generation: number;
  guards: readonly { feature: string; artifact: string }[];
  candidateGeneration: number | null;
  candidateGuards: readonly { feature: string; artifact: string }[] | null;
  message: string | null;
}> {
  const result = await getPool().query(
    `SELECT state, generation::int AS generation, guards,
            candidate_generation::int AS "candidateGeneration", candidate_guards AS "candidateGuards",
            message
       FROM guard_enforcement WHERE tenant_id = 'org_acme' AND hook = 'job.beforeComplete'`,
  );
  const row: unknown = result.rows[0];
  if (row === undefined) throw new Error('tenant A has no guard enforcement row');
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the row the query selects
  return row as Awaited<ReturnType<typeof enforcementRow>>;
}

/**
 * The operator's override: reports tenant A's guard rollout state by hand (`eachform guard-rollout
 * report`), exactly as the app's enforcement row has it: the candidate while staging or blocked,
 * the enforced set once open. The app's own rollout steps report each committed step themselves.
 */
export async function reportRollout(): Promise<Record<string, unknown>> {
  const row = await enforcementRow();
  const pending = row.state === 'staging' || row.state === 'blocked';
  const generation = pending ? (row.candidateGeneration ?? row.generation) : row.generation;
  const guards = pending ? (row.candidateGuards ?? []) : row.guards;
  return eachform(
    'publisher',
    'guard-rollout',
    'report',
    ...APP_ENV,
    '--tenant',
    'tenant-a',
    '--hook',
    'job.beforeComplete',
    '--state',
    row.state,
    '--generation',
    String(generation),
    ...guards.flatMap((guard) => ['--guard', `${guard.feature}=${guard.artifact}`]),
    ...(row.message === null ? [] : ['--message', row.message]),
  );
}

/** A browser-shaped page request of the feature. */
export function pageRequest(cookie: string, slug: string, pageContext: Record<string, string>) {
  return call('POST', '/api/eachform/pages', {
    base: stack().managed.appUrl,
    body: { surface: 'custom.page', slug, pageContext },
    headers: browserHeaders(cookie),
  });
}

/** A browser-shaped submit of one of the feature's forms (a fresh idempotency key). */
export function pageSubmit(
  cookie: string,
  body: {
    slug: string;
    pageContext: Record<string, string>;
    formId: string;
    values: Record<string, unknown>;
    expectedVersion?: number;
  },
) {
  return call('POST', '/api/eachform/page-submit', {
    base: stack().managed.appUrl,
    body: {
      surface: 'custom.page',
      feature: FEATURE,
      pageId: body.slug,
      idempotencyKey: randomBytes(16).toString('hex'),
      ...body,
    },
    headers: browserHeaders(cookie),
  });
}

/** One checklist record as the pages serve it. */
export interface Checklist {
  readonly id: string;
  readonly version: number;
  readonly body: Record<string, unknown>;
}

/** The outstanding inspections the list page shows. */
export async function outstanding(cookie: string): Promise<Checklist[]> {
  const page = await pageRequest(cookie, 'outstanding-inspections', {});
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a page-response body
  const body = page.body as { page?: { panel: { data: Record<string, { items: Checklist[] }> } } };
  const lists = Object.values(body.page?.panel.data ?? {});
  return lists.flatMap((list) => list.items ?? []);
}

/** The app's own checklist record of a job (host table `job_checklists`), or null. */
export async function hostChecklist(jobId: string): Promise<Record<string, unknown> | null> {
  const result = await getPool().query('SELECT * FROM job_checklists WHERE job_id = $1', [jobId]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one row
  return (result.rows[0] as Record<string, unknown> | undefined) ?? null;
}
