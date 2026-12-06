// Host menus (ADR-0041): registration (contract and catalog), and resolution of the tenant's
// signed profile over the links the host shows each person, with the usual menu for everything
// else.
import type { ArrangedItem, UiTree } from '@eachform/protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { TrustedContext } from './context.ts';
import { EachformConfigError } from './errors.ts';
import { startFakeRuntime } from './fake-runtime.ts';
import type { FakePage, FakePanel, FakeRuntime, SlotCall } from './fake-runtime.ts';
import { navEntry } from './navigation-register.ts';
import { createEachformServer } from './server.ts';
import type { EachformServer } from './server.ts';
import { captureLogger } from './testing.ts';
import type { CapturingLogger } from './testing.ts';

const MENU = 'app.navigation';
const PAGE_TREE: UiTree = { protocol: 1, data: {}, root: { type: 'text', value: 'Hello' } };
const EQUIPMENT: FakePage = {
  slug: 'equipment',
  title: 'Equipment',
  navigation: { label: 'Equipment', order: 10 },
  audience: { roles: ['supervisor', 'admin'] },
  panel: { feature: 'equipment', panelId: 'equipment', tree: PAGE_TREE },
};
const SUPERVISOR: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'user_sup', roles: ['supervisor'] },
};
const TECHNICIAN: TrustedContext = {
  tenantId: 'tenant-a',
  actor: { id: 'user_tech', roles: ['technician'] },
};

/** Team first under a new name, Customers hidden, Equipment in a group. */
const PROFILE: UiTree = {
  protocol: 1,
  data: {},
  root: {
    type: 'menu',
    items: [
      { entry: 'team', label: 'Crew' },
      { group: 'Tools', items: [{ page: 'equipment' }] },
    ],
    hidden: [{ entry: 'customers' }],
  },
};

let runtime: FakeRuntime;
let capture: CapturingLogger;
let eachform: EachformServer;
let served: readonly FakePanel[];
let slowMs: number;

function build(): EachformServer {
  const server = createEachformServer({
    appId: 'app_fieldservice',
    environment: 'development',
    runtime: runtime.config,
    resolveContext: () => SUPERVISOR,
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    roles: {
      technician: { description: 'Works jobs' },
      supervisor: { description: 'Runs the team' },
      admin: { description: 'Runs the account' },
    },
    logger: capture.logger,
    slotRoute: { allowedOrigins: ['http://app.test'] },
  });
  server.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A feature page under /custom/<slug>.',
    context: z.strictObject({}),
    permissions: ['jobs.read'],
    navigation: { placement: 'main', description: 'Main navigation' },
    authorize: ({ actor }) => !actor.roles.includes('technician'),
  });
  server.navigation(MENU, {
    version: '1.0.0',
    description: 'The main navigation.',
    label: 'The main menu',
    entries: [
      navEntry('jobs', { label: 'Jobs', href: '/jobs', reserved: true }),
      navEntry('customers', { label: 'Customers', href: '/customers' }),
      navEntry('team', { label: 'Team', href: '/team', roles: ['supervisor', 'admin'] }),
      navEntry('customize', {
        label: 'Customize',
        href: '/customize',
        reserved: true,
        visible: ({ context }) => context.actor.roles.includes('admin'),
      }),
    ],
    pages: { surface: 'custom.page', href: (slug) => `/custom/${slug}` },
    catalog: { authorable: true },
  });
  return server;
}

beforeAll(async () => {
  runtime = await startFakeRuntime();
});

afterAll(async () => {
  await runtime.close();
});

beforeEach(() => {
  runtime.reset();
  runtime.pages = () => [EQUIPMENT];
  served = [];
  slowMs = 0;
  runtime.panels = async (call: SlotCall) => {
    if (slowMs > 0) await new Promise((resolve) => setTimeout(resolve, slowMs));
    return call.slot === MENU ? served : [];
  };
  capture = captureLogger();
  eachform = build();
});

const keys = (items: readonly ArrangedItem[]) =>
  items.map((item) =>
    item.kind === 'link'
      ? item.link.key
      : `${item.label}[${item.links.map((link) => link.key).join(',')}]`,
  );

describe('registration', () => {
  it('exports the menu in the contract and the catalog with labels and roles', () => {
    const { bundle } = eachform.exportContract();
    expect(bundle.slots[MENU]?.menu).toEqual({
      entries: [
        { id: 'jobs', label: 'Jobs', reserved: true },
        { id: 'customers', label: 'Customers' },
        { id: 'team', label: 'Team' },
        { id: 'customize', label: 'Customize', reserved: true },
      ],
      pages: 'custom.page',
    });
    const { catalog } = eachform.exportCatalog();
    const menu = catalog.capabilities[`slot:${MENU}`];
    expect(menu).toMatchObject({ authorable: true, label: 'The main menu' });
    expect(menu?.menu?.entries[2]).toEqual({
      id: 'team',
      label: 'Team',
      reserved: false,
      roles: ['supervisor', 'admin'],
    });
    expect(JSON.stringify(bundle)).not.toContain('/team');
  });

  it('refuses menus a profile could not use safely', () => {
    const base = { version: '1.0.0', description: 'x', label: 'X' };
    const attempt = (name: string, extra: Record<string, unknown>) => () =>
      eachform.navigation(name, {
        ...base,
        entries: [navEntry('a', { label: 'A', href: '/a' })],
        ...extra,
      });
    expect(attempt('m.one', { entries: [] })).toThrow(/entries/);
    expect(
      attempt('m.two', {
        entries: [
          navEntry('a', { label: 'A', href: '/a' }),
          navEntry('a', { label: 'B', href: '/b' }),
        ],
      }),
    ).toThrow(/twice/);
    expect(
      attempt('m.three', {
        entries: [
          navEntry('a', { label: 'A', href: '/a' }),
          navEntry('b', { label: 'B', href: '/b', reserved: true }),
          navEntry('c', { label: 'C', href: '/c' }),
        ],
      }),
    ).toThrow(/lead or trail/);
    expect(attempt('m.four', { entries: [navEntry('a', { label: 'A', href: '//evil' })] })).toThrow(
      /href/,
    );
    expect(attempt('m.five', { pages: { surface: 'nope', href: () => '/' } })).toThrow(
      /pages.surface/,
    );
    expect(attempt('m.six', { timeoutMs: 10 })).toThrow(EachformConfigError);
    for (const name of ['m.one', 'm.two', 'm.three', 'm.four', 'm.five', 'm.six']) {
      expect(Object.keys(eachform.exportContract().bundle.slots)).not.toContain(name);
    }
  });
});

describe('resolution', () => {
  it("is the host's usual menu when no profile is installed", async () => {
    const menu = await eachform.resolveNavigation(SUPERVISOR);
    expect(menu).toMatchObject({ status: 'default', reason: 'no_profile' });
    expect(keys(menu.items)).toEqual([
      'entry:jobs',
      'entry:customers',
      'entry:team',
      'page:equipment',
    ]);
    expect(menu.preview).toBeUndefined();
  });

  it("arranges the links by the tenant's profile, reserved entries in place", async () => {
    served = [{ feature: 'acme-menu', panelId: 'app-navigation', tree: PROFILE }];
    const menu = await eachform.resolveNavigation(SUPERVISOR, { preview: true });
    expect(menu).toMatchObject({ status: 'customized', feature: 'acme-menu' });
    expect(keys(menu.items)).toEqual(['entry:jobs', 'entry:team', 'Tools[page:equipment]']);
    expect(menu.items[1]).toMatchObject({
      link: { label: 'Crew', ownLabel: 'Team', href: '/team' },
    });
    expect(menu.preview?.profile).toMatchObject({ hidden: [{ entry: 'customers' }] });
    expect(runtime.slotCalls.at(-1)?.slotContext).toEqual({});
  });

  it('never shows a link the host would not show this person', async () => {
    served = [{ feature: 'acme-menu', panelId: 'app-navigation', tree: PROFILE }];
    const menu = await eachform.resolveNavigation(TECHNICIAN);
    // Team (supervisors) and Equipment (pages a technician may not open) stay out; the empty
    // Tools group is dropped; Customize stays admin-only.
    expect(keys(menu.items)).toEqual(['entry:jobs']);
    const admin = { ...SUPERVISOR, actor: { id: 'user_admin', roles: ['admin'] } };
    const adminMenu = await eachform.resolveNavigation(admin);
    expect(keys(adminMenu.items).at(-1)).toBe('entry:customize');
  });

  it('refuses a profile that moves a reserved entry, whatever the runtime says', async () => {
    const tree: UiTree = {
      protocol: 1,
      data: {},
      root: { type: 'menu', items: [{ entry: 'team' }], hidden: [{ entry: 'jobs' }] },
    };
    served = [{ feature: 'acme-menu', panelId: 'app-navigation', tree }];
    const menu = await eachform.resolveNavigation(SUPERVISOR);
    expect(menu).toMatchObject({ status: 'default', reason: 'withheld' });
    expect(keys(menu.items)[0]).toBe('entry:jobs');
    expect(capture.events.map((e) => e.event)).toContain('eachform.navigation.refused');
  });

  it('applies no profile when two features arrange the menu', async () => {
    served = [
      { feature: 'acme-menu', panelId: 'app-navigation', tree: PROFILE },
      { feature: 'other-menu', panelId: 'app-navigation', tree: PROFILE },
    ];
    expect(await eachform.resolveNavigation(SUPERVISOR)).toMatchObject({
      status: 'default',
      reason: 'conflict',
    });
  });

  it('is the usual menu when the runtime is slow or failing, and nothing when signed out', async () => {
    served = [{ feature: 'acme-menu', panelId: 'app-navigation', tree: PROFILE }];
    slowMs = 1000;
    const menu = await eachform.resolveNavigation(SUPERVISOR);
    expect(menu).toMatchObject({ status: 'default', reason: 'unavailable' });
    expect(menu.diagnosticId).toMatch(/.+/);
    expect(keys(menu.items)).toEqual([
      'entry:jobs',
      'entry:customers',
      'entry:team',
      'page:equipment',
    ]);
    slowMs = 0;
    expect(await eachform.resolveNavigation(null)).toMatchObject({
      reason: 'signed_out',
      items: [],
    });
  });
});
