// DF-9 (docs/plans/console-dogfood-plan.md §3): the Console customized by an organization that
// uses it, from the Console's own UI, on the scripted model. Run with `pnpm -C tests/e2e exec
// vitest run --config vitest.console.config.ts` (needs infra:up, e2e:browsers, the binaries and
// the management frontend built); E2E_SCREENS=<dir> keeps a screenshot of each step.
//
// The story and what it proves, step by step (docs/dogfood/report.md has the results):
// 1. Northwind (the seed's `acme`) uses the Console; Eachform is the provider of the `console`
//    application with its own operator; Birch, a second organization, sees no change throughout.
// 2. Northwind's owner opens a feature page, clicks Customize and asks for a release checklist;
//    Studio drafts it, previews it and Publish takes it live under Recommended. The checklist is
//    custom pages, not a panel in `feature.details.sidebar` (that slot has no access classes and
//    panels floor to review, ADR-0040); ticking it writes through the storage role.
// 3. Northwind asks Studio for a rule on `publication.approve`: Studio cannot build guards and
//    says so. Eachform offers a release-guard template (suite, evidence, offer, all by CLI);
//    Northwind uses it, Studio shows it waiting for review, the operator approves it in the
//    Console's Reviews with the guard evidence and reports the rollout; Studio shows it live.
// 4. With the guard live, Northwind approving a release of its own app is refused in plain words
//    (the page and the API's 422). Turning features off and on stays available (D4).
// 5. Break-glass: management restarted with EACHFORM_CONSOLE_FEATURES=off is the plain Console
//    (no Customize, no checklist, approvals unguarded), audited; back on restores it. The guard's
//    own kill switch (the operator's `disable`) then lets the refused approval through.
// D7 (features off by default, the break-glass audited) is apps/management/tests/console_features_off.rs.
import { writeFileSync } from 'node:fs';

import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import * as ui from './console-dogfood/console-ui.ts';
import {
  approveByApi,
  cli,
  EQUIPMENT,
  eventually,
  GUARD_FEATURE,
  northwindOffers,
  northwindSwitches,
  offerReleaseGuard,
  operatorToken,
  prop,
  reportRollout,
  switchGuard,
  tenantAsks,
} from './console-dogfood/provider.ts';
import {
  CONSOLE_APP_ENV,
  ConsoleStack,
  NORTHWIND,
  OPERATOR,
  OTHER,
} from './console-dogfood/stack.ts';
import { REPO } from './managed/service.ts';
import { editor, LONG } from './studio-ui.ts';

const FEATURE_PAGE = `/orgs/${NORTHWIND.slug}/apps/fieldservice/features/${EQUIPMENT}`;
const CHECKLIST = `/orgs/${NORTHWIND.slug}/custom/release-checklist`;
const reviewPage = (id: string) =>
  `/orgs/${NORTHWIND.slug}/apps/fieldservice/environments/development/reviews/${id}`;
const ASK =
  'We need a release checklist for our applications: QA sign-off, docs updated, support briefed.';
const ASK_GUARD = 'Before anyone approves a publication, the release checklist must be complete.';
const REFUSAL = 'Complete the release checklist first.';

const timings: Record<string, number> = {};
const since = (start: number) => Math.round(performance.now() - start);

describe('DF-9: an organization customizes the Console from Studio', () => {
  const adminUrl = process.env['E2E_CONTROL_ADMIN_URL'] ?? '';
  const stack = new ConsoleStack({
    dir: `${REPO}target/e2e-console-dogfood`,
    adminUrl,
    database: 'eachform_control_e2e_console_dogfood',
    storageRole: 'eachform_storage_e2e_console_dogfood',
    ports: { management: 8393, runtime: 7393, engine: 8893 },
    echo: process.env['E2E_ECHO'] === '1',
  });
  let browser: Browser;
  let northwind: Page;
  let operator: string;
  const asked: { a?: string; b?: string } = {};

  beforeAll(async () => {
    if (adminUrl === '')
      throw new Error('E2E_CONTROL_ADMIN_URL is not set: run `mise run e2e:console`');
    const start = performance.now();
    await stack.prepare();
    await stack.startAll();
    browser = await chromium.launch();
    northwind = await ui.signIn(browser, stack.managementUrl, NORTHWIND.owner);
    timings['stack up'] = since(start);
  });

  afterAll(async () => {
    await browser?.close();
    await stack.stopAll();
    if (process.env['E2E_KEEP'] !== '1') stack.dropAll();
    writeFileSync(`${stack.config.dir}/timings.json`, `${JSON.stringify(timings, null, 2)}\n`);
    console.warn('DF-9 timings (ms)', timings);
  });

  it('1. Northwind, Eachform as the Console provider, and Birch', async () => {
    // Northwind is also a provider of its own app: two of its tenants ask it for Equipment
    // Management through Studio's API, so it has requests waiting in its own Console.
    await northwindOffers(stack);
    asked.a = await tenantAsks(stack, 'tenant-a');
    asked.b = await tenantAsks(stack, 'tenant-b');
    operator = await operatorToken(browser, stack);
    const policy = await cli(stack, operator, 'policy', 'show', ...CONSOLE_APP_ENV);
    expect(prop(policy, 'policy', 'preset')).toBe('recommended');
  });

  it('2. Customize → a release checklist, previewed, live under Recommended, ticked', async () => {
    const page = northwind;
    await page.goto(FEATURE_PAGE);
    await ui.shoot(page, '2a-feature-page');
    await ui.openCustomize(page);
    const start = performance.now();
    await ui.startNewFeature(page, ASK, 'Release checklist');
    await editor(page).getByRole('tab', { name: 'Preview' }).click();
    await editor(page).getByTestId('preview-page').first().waitFor(LONG);
    timings['prompt → preview'] = since(start);
    await ui.shoot(page, '2b-draft-preview');
    await editor(page).getByRole('tab', { name: 'Chat' }).click();
    await ui.publish(page, '1.0.0', 'permit');
    await ui.liveInEditor(page);
    timings['prompt → live'] = since(start);
    await ui.shoot(page, '2c-live');

    // The menu has it; its page lists Northwind's applications and links each one's checklist.
    await page.goto(CHECKLIST);
    await page.getByRole('link', { name: 'Release checklist' }).first().waitFor();
    await page.getByRole('link', { name: 'Open its checklist' }).first().click();
    await page.getByRole('heading', { name: 'Application release checklist' }).waitFor();
    await page.getByLabel('Feature').fill(EQUIPMENT);
    for (const box of ['QA sign-off', 'Docs updated', 'Support briefed']) {
      // oxlint-disable-next-line no-await-in-loop -- one box at a time
      await page.getByLabel(box).check();
    }
    await page.getByRole('button', { name: 'Save checklist' }).click();
    await page.getByText(EQUIPMENT, { exact: true }).first().waitFor(LONG);
    await ui.shoot(page, '2d-checklist-ticked');
    const stored = await stack.sql<{ n: number }>(
      'SELECT count(*)::int AS n FROM eachform.feature_storage',
    );
    expect(stored[0]?.n).toBeGreaterThan(0);
    const audited = await stack.sql<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_events WHERE action = 'console.feature_submit.written'",
    );
    expect(audited[0]?.n).toBe(1);

    // Birch sees no change: no menu entry, and the page is not found.
    const birch = await ui.signIn(browser, stack.managementUrl, OTHER.owner);
    const missing = await birch.goto(`/orgs/${OTHER.slug}/custom/release-checklist`);
    expect(missing?.status()).toBe(404);
    await birch.goto(`/orgs/${OTHER.slug}/apps`);
    await expect.poll(() => birch.getByRole('link', { name: 'Release checklist' }).count()).toBe(0);
    await ui.shoot(birch, '2e-birch-unchanged');
    await birch.context().close();
  });

  it('3. a guard on publication.approve: Studio refuses, the template waits for Eachform review', async () => {
    const page = northwind;
    await page.goto(FEATURE_PAGE);
    await ui.openCustomize(page);
    await ui
      .drawer(page)
      .getByRole('button', { name: 'Change Release checklist', exact: true })
      .click();
    await ui.send(page, ASK_GUARD, 'invalid');
    await editor(page)
      .getByText('Studio can’t add rules that block an action in the app yet.')
      .waitFor();
    await ui.shoot(page, '3a-studio-refuses-guard');

    // Eachform offers the guard as a template, through its CLI (suite first: evidence gates it).
    await offerReleaseGuard(stack, operator);
    await page.reload();
    await ui.openCustomize(page);
    await ui.useTemplate(page, 'Console release guard');
    const view = ui.drawer(page).getByTestId('offer-view');
    await view.getByText('Waiting for Eachform review.').waitFor(LONG);
    await ui.shoot(page, '3b-waiting-for-review');

    // The operator approves in the Console's Reviews, where the guard evidence is shown.
    const listed = await cli(stack, operator, 'reviews', 'list', ...CONSOLE_APP_ENV);
    const reviews: unknown = prop(listed, 'reviews');
    if (!Array.isArray(reviews)) throw new Error(`reviews list answered ${JSON.stringify(listed)}`);
    const review: unknown = reviews.find(
      (r) => prop(r, 'feature') === GUARD_FEATURE && prop(r, 'state') === 'awaiting_approval',
    );
    expect(prop(review, 'evidence', 'state')).toBe('approved');
    const reviewId = String(prop(review, 'id'));
    const artifact = String(prop(review, 'artifactDigest'));
    const op = await ui.signIn(browser, stack.managementUrl, OPERATOR);
    await ui.openReview(
      op,
      `/orgs/eachform/apps/console/environments/development/reviews/${reviewId}`,
    );
    await op.getByText('Your tests passed for the publication.approve guard.').waitFor();
    await ui.shoot(op, '3c-operator-review');
    const before = await stack.generation();
    const start = performance.now();
    await ui.approveOnPage(op);
    await op.context().close();

    // The Console has no guard fleet: the operator reports the rollout once the runtime has it.
    const generation = await eventually('the guard in a new generation', async () => {
      const now = await stack.generation();
      return now > before ? now : undefined;
    });
    const row = ui.drawer(page).getByTestId(`customization-${GUARD_FEATURE}`);
    await ui.home(page);
    await row.getByText('Publishing', { exact: true }).waitFor(LONG);
    await reportRollout(stack, operator, generation, artifact);
    await eventually('Studio to show the guard live', async () => {
      await page.reload();
      await ui.openCustomize(page);
      await ui.drawer(page).getByRole('heading', { name: 'Your customizations' }).waitFor();
      return (await row.getByText('Live', { exact: true }).count()) > 0 ? true : undefined;
    });
    timings['guard review → live'] = since(start);
    await ui.shoot(page, '3d-guard-live');
  });

  it('4. the guard refuses Northwind’s approval in plain words; switching stays available', async () => {
    const page = northwind;
    await ui.openReview(page, reviewPage(String(asked.b)));
    await ui.approveOnPage(page);
    await page.getByText('Not approved').waitFor();
    await page.getByText(REFUSAL).waitFor();
    await ui.shoot(page, '4a-approval-refused');
    const api = await approveByApi(stack, String(asked.a));
    expect(api.status).toBe(422);
    expect(prop(api.body, 'code')).toBe('guard_denied');
    expect(prop(api.body, 'message')).toBe(REFUSAL);

    // D4: switching is never guarded. Northwind turns its checklist off and on again in Studio.
    await page.goto(FEATURE_PAGE);
    await ui.openCustomize(page);
    const checklist = ui.drawer(page).getByTestId(/^customization-studio-tenant-/);
    await ui.switchFeature(page, checklist, 'turn-off');
    await ui.switchFeature(page, checklist, 'turn-on');
    await checklist.getByTestId('turn-off').waitFor(LONG);
  });

  it('5. break-glass: features off is the plain Console, audited; on restores it', async () => {
    await stack.stopManagement();
    await stack.startWeb('off');
    stack.startWorkers('off');
    const page = northwind;
    await page.goto(FEATURE_PAGE);
    await page.getByRole('heading', { name: 'Equipment management' }).waitFor();
    expect(await page.getByRole('button', { name: 'Customize', exact: true }).count()).toBe(0);
    expect(await page.getByRole('link', { name: 'Release checklist' }).count()).toBe(0);
    await ui.shoot(page, '5a-features-off');
    expect((await page.goto(CHECKLIST))?.status()).toBe(404);
    // Unguarded: tenant-a's request is approved.
    const approved = await approveByApi(stack, String(asked.a));
    expect(approved.status).toBe(200);
    expect(prop(approved.body, 'state')).toBe('approved');
    const audited = await stack.sql<{ action: string }>(
      "SELECT action FROM audit_events WHERE action LIKE 'console.features.%' ORDER BY created_at DESC LIMIT 1",
    );
    expect(audited[0]?.action).toBe('console.features.off');
    expect(stack.log('management-web')).toContain('Console features are off');

    await stack.stopManagement();
    await stack.startWeb('on');
    stack.startWorkers('on');
    await page.goto(CHECKLIST);
    await page.getByRole('link', { name: 'Open its checklist' }).first().waitFor();
    await ui.shoot(page, '5b-features-on-again');
    const on = await stack.sql<{ action: string }>(
      "SELECT action FROM audit_events WHERE action LIKE 'console.features.%' ORDER BY created_at DESC LIMIT 1",
    );
    expect(on[0]?.action).toBe('console.features.on');

    // Guarded again; D4 while the guard is live; then the guard's kill switch lets it through.
    const refused = await approveByApi(stack, String(asked.b));
    expect(refused.status).toBe(422);
    await eventually('tenant-a installed', async () => {
      const listed = await stack.cli(stack.setup.tokens.northwindOwner, [
        'installations',
        'list',
        '--app',
        'fieldservice',
        '--env',
        'development',
      ]);
      return listed.stdout.includes('tenant-a') ? true : undefined;
    });
    await northwindSwitches(stack, 'tenant-a', 'disable');
    await northwindSwitches(stack, 'tenant-a', 'enable');
    const before = await stack.generation();
    await switchGuard(stack, operator, 'disable');
    const through = await eventually('the approval once the guard is off', async () => {
      if ((await stack.generation()) <= before) return undefined;
      const answer = await approveByApi(stack, String(asked.b));
      return answer.status === 200 ? answer : undefined;
    });
    expect(prop(through.body, 'state')).toBe('approved');
    await page.goto(reviewPage(String(asked.b)));
    await ui.shoot(page, '5c-approved-after-guard-off');
    await switchGuard(stack, operator, 'enable');
  });
});
