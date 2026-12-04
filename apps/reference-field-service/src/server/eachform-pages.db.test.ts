// The app's page surface with its real registrations, against the SDK's fake runtime and the
// seeded database: the `jobs.list` resource's scoping, and our rule for feature pages applied to
// navigation and direct reads independently. The real runtime and browser are covered by
// tests/e2e (custom-pages.e2e.ts).
import type { FakePage, NavigationCall, PageCall } from '@eachform/server/testing';
import { describe, expect, it } from 'vitest';

import { actorFor, useSeededDatabase } from '../test/db.ts';
import { fakeRuntime } from '../test/eachform-env.ts';
import { USERS } from './db/seed-data.ts';
import { eachform, trustedContextFor } from './eachform.ts';

useSeededDatabase();

const LIST: FakePage = {
  slug: 'scheduled-jobs',
  title: 'Scheduled jobs',
  navigation: { label: 'Scheduled jobs', order: 10 },
  panel: {
    feature: 'scheduled-jobs',
    panelId: 'scheduled-jobs',
    tree: {
      protocol: 1,
      data: { view: { resource: 'jobs.list', input: { status: 'scheduled' } } },
      root: {
        type: 'list',
        items: { bind: 'data.view.items' },
        item: { type: 'text', value: { bind: 'item.title' } },
      },
    },
  },
};

/** Installed for tenant A only, like eachform/eachform.local.json. */
function installed(call: PageCall | NavigationCall): readonly FakePage[] {
  return call.context.tenantId === 'tenant-a' ? [LIST] : [];
}

async function contextOf(user: (typeof USERS)[keyof typeof USERS]) {
  return trustedContextFor(await actorFor(user));
}

const OPEN = { surface: 'custom.page', slug: 'scheduled-jobs' } as const;

type PageOutcome = Awaited<ReturnType<typeof eachform.resolvePage>>;

/** The `view` data source's items of a resolved page, as plain records. */
function viewItems(result: PageOutcome): Readonly<Record<string, unknown>>[] {
  if (result.status !== 'ok') throw new Error(`expected a page, got ${result.status}`);
  const view = result.page.panel.data['view'];
  const items = typeof view === 'object' && view !== null && 'items' in view ? view['items'] : null;
  if (!Array.isArray(items)) throw new Error('the page has no view items');
  return items.filter(
    (item): item is Readonly<Record<string, unknown>> =>
      typeof item === 'object' && item !== null && !Array.isArray(item),
  );
}

describe('custom.page', () => {
  it.each([
    ['supervisor', USERS.acmeSupervisor],
    ['admin', USERS.acmeAdmin],
  ])(
    'lists and opens the page for an %s, with the organization’s scheduled jobs',
    async (_, user) => {
      fakeRuntime.pages = installed;
      const context = await contextOf(user);
      expect(await eachform.listNavigation(context)).toMatchObject([
        { surface: 'custom.page', slug: 'scheduled-jobs', label: 'Scheduled jobs' },
      ]);
      const items = viewItems(await eachform.resolvePage(context, OPEN));
      expect(items.length).toBeGreaterThan(0);
      expect(items.every((item) => item['status'] === 'scheduled')).toBe(true);
    },
  );

  it('shows technicians no entry and no page (our rule), on both paths', async () => {
    fakeRuntime.pages = installed;
    const context = await contextOf(USERS.acmeTech1);
    expect(await eachform.listNavigation(context)).toEqual([]);
    expect(await eachform.resolvePage(context, OPEN)).toEqual({ status: 'not_found' });
  });

  it('shows another organization nothing, whatever the runtime answers', async () => {
    // Even a runtime that served tenant A's page to tenant B would only show tenant B's jobs:
    // the resource is scoped by our session, never by the page.
    fakeRuntime.pages = () => [LIST];
    const birch = await contextOf(USERS.birchSupervisor);
    const acme = await contextOf(USERS.acmeSupervisor);
    const acmeIds = new Set(
      viewItems(await eachform.resolvePage(acme, OPEN)).map((item) => item['id']),
    );
    const birchItems = viewItems(await eachform.resolvePage(birch, OPEN));
    expect(birchItems.some((item) => acmeIds.has(item['id']))).toBe(false);
    // With the real installation (tenant A only), tenant B has neither entry nor page.
    fakeRuntime.pages = installed;
    expect(await eachform.listNavigation(birch)).toEqual([]);
    expect(await eachform.resolvePage(birch, OPEN)).toEqual({ status: 'not_found' });
  });

  it('treats a bad URL context as no page', async () => {
    fakeRuntime.pages = installed;
    const context = await contextOf(USERS.acmeSupervisor);
    expect(
      await eachform.resolvePage(context, { ...OPEN, pageContext: { jobId: 'x'.repeat(500) } }),
    ).toEqual({ status: 'not_found' });
  });
});

describe('jobs.list', () => {
  it('honours the limit', async () => {
    fakeRuntime.pages = () => [
      {
        ...LIST,
        panel: {
          feature: 'scheduled-jobs',
          panelId: 'scheduled-jobs',
          tree: {
            protocol: 1,
            data: { view: { resource: 'jobs.list', input: { limit: 1 } } },
            root: { type: 'text', value: 'x' },
          },
        },
      },
    ];
    const result = await eachform.resolvePage(await contextOf(USERS.acmeSupervisor), OPEN);
    expect(viewItems(result)).toHaveLength(1);
  });
});
