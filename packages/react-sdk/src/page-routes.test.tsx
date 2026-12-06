// Nested pages (ADR-0039) in the browser: links carry their target's path and the host's URL
// under EachformPageRoutes; breadcrumbs name the pages above with aria-current on this one; a
// form with `done` returns to its page after a save, which says what was saved once, politely;
// a link wrapped in `when` is still a row action, shown only where its test holds.

import type { PageTrail } from '@eachform/protocol';
// `then` is the wire name of a `when` node's branch; these objects are never awaited.
/* oxlint-disable unicorn/no-thenable */
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EachformBreadcrumbs } from './breadcrumbs.tsx';
import type { LinkProps } from './components.tsx';
import { EachformPage } from './eachform-page.tsx';
import { postPageNotice } from './page-notice.tsx';
import { EachformPageRoutes } from './page-routes.tsx';
import type { LinkContext, PageNavigate } from './page-routes.tsx';
import { DIAGNOSTIC_ID, treeWith } from './test-fixtures.ts';
import { json } from './test-harness.ts';
import { validateTree } from './validate.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.sessionStorage.clear();
});

const SURFACE = 'custom.page';
const PARENTS = { 'equipment-checkout': 'equipment' };

function href(path: readonly string[], context: LinkContext): string {
  const query = new URLSearchParams(Object.entries(context).map(([k, v]) => [k, String(v)]));
  const search = query.size === 0 ? '' : `?${query.toString()}`;
  return `/custom/${path.map(encodeURIComponent).join('/')}${search}`;
}

const JOBS = {
  type: 'list',
  items: { bind: 'data.jobs.items' },
  item: {
    type: 'stack',
    children: [
      { type: 'text', value: { bind: 'item.title' } },
      {
        type: 'when',
        test: { ne: [{ bind: 'item.status' }, 'completed'] },
        then: {
          type: 'link',
          label: 'Check out equipment',
          page: 'equipment-checkout',
          context: { jobId: { bind: 'item.id' } },
        },
      },
    ],
  },
};

function equipmentPanel(): Record<string, unknown> {
  return {
    feature: 'equipment',
    panelId: 'equipment',
    diagnosticId: DIAGNOSTIC_ID,
    tree: treeWith(JOBS, { jobs: { resource: 'jobs.list', input: {} } }),
    data: {
      jobs: {
        items: [
          { id: 'job_open', title: 'Rooftop install', status: 'in_progress' },
          { id: 'job_done', title: 'Gateway install', status: 'completed' },
        ],
      },
    },
  };
}

const CHECKOUT = {
  type: 'form',
  id: 'view',
  submit: {
    createRecord: { collection: 'checkouts', set: { jobId: { bind: 'slot.jobId' } } },
  },
  children: [
    { type: 'input', name: 'equipment', label: 'Equipment', inputType: 'text', maxLength: 120 },
    {
      type: 'select',
      name: 'condition',
      label: 'Condition',
      options: [
        { value: 'ok', label: 'Good' },
        { value: 'worn', label: 'Worn' },
      ],
    },
  ],
  submitLabel: 'Check out equipment',
  done: { page: 'equipment', message: 'Checked out {equipment} ({condition})' },
};

function checkoutPanel(form: unknown = CHECKOUT): Record<string, unknown> {
  return {
    feature: 'equipment',
    panelId: 'equipment-checkout',
    diagnosticId: DIAGNOSTIC_ID,
    tree: treeWith(form, {}),
    data: {},
  };
}

const CHECKOUT_PAGE = {
  slug: 'equipment-checkout',
  title: 'Check out equipment',
  trail: [{ slug: 'equipment', title: 'Equipment' }] satisfies PageTrail,
  parents: PARENTS,
};

function stubSubmit(): void {
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof globalThis.fetch>(async () => json({ panel: checkoutPanel() })),
  );
}

describe('links between nested pages', () => {
  it('carry the target path and the host URL', () => {
    const seen: LinkProps[] = [];
    function Spy(props: LinkProps): ReactNode {
      seen.push(props);
      return <a href={props.href}>{props.children}</a>;
    }
    render(
      <EachformPageRoutes href={href}>
        <EachformPage
          page={{
            slug: 'equipment',
            title: 'Equipment',
            parents: PARENTS,
            panel: equipmentPanel(),
          }}
          surface={SURFACE}
          components={{ Link: Spy }}
        />
      </EachformPageRoutes>,
    );
    expect(seen[0]).toMatchObject({
      slug: 'equipment-checkout',
      path: ['equipment', 'equipment-checkout'],
      href: '/custom/equipment/equipment-checkout?jobId=job_open',
    });
  });

  it('render as links by default under page routes, and as text without them', () => {
    const page = { slug: 'equipment', title: 'Equipment', parents: PARENTS };
    const { unmount } = render(
      <EachformPageRoutes href={href}>
        <EachformPage page={{ ...page, panel: equipmentPanel() }} surface={SURFACE} />
      </EachformPageRoutes>,
    );
    expect(screen.getByRole('link', { name: 'Check out equipment' }).getAttribute('href')).toBe(
      '/custom/equipment/equipment-checkout?jobId=job_open',
    );
    unmount();
    render(<EachformPage page={{ ...page, panel: equipmentPanel() }} surface={SURFACE} />);
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('show a when-wrapped link as a row action only where its test holds', () => {
    render(
      <EachformPageRoutes href={href}>
        <EachformPage
          page={{
            slug: 'equipment',
            title: 'Equipment',
            parents: PARENTS,
            panel: equipmentPanel(),
          }}
          surface={SURFACE}
        />
      </EachformPageRoutes>,
    );
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    const [open, done] = rows;
    if (!open || !done) throw new Error('two rows');
    expect(within(open).getByRole('link', { name: 'Check out equipment' })).toBeDefined();
    expect(within(done).queryByRole('link')).toBeNull();
    // It sits in the row's actions, not under its fields.
    expect(open.querySelector('.eachform-list__actions a')).not.toBeNull();
  });
});

describe('breadcrumbs', () => {
  it('name the pages above, carrying only what each reads, and mark the current page', () => {
    render(
      <EachformPageRoutes href={href}>
        <EachformBreadcrumbs
          page={{
            title: 'Return equipment',
            trail: [
              { slug: 'equipment', title: 'Equipment' },
              { slug: 'equipment-checkout', title: 'Check out equipment', context: ['jobId'] },
            ],
          }}
          pageContext={{ jobId: 'job_1', recordId: 'rec_1' }}
        />
      </EachformPageRoutes>,
    );
    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' });
    const links = within(nav).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/custom/equipment',
      '/custom/equipment/equipment-checkout?jobId=job_1',
    ]);
    const current = within(nav).getByText('Return equipment');
    expect(current.getAttribute('aria-current')).toBe('page');
    expect(within(nav).getAllByRole('listitem')).toHaveLength(3);
  });

  it('are not drawn for a top page', () => {
    const { container } = render(<EachformBreadcrumbs page={{ title: 'Equipment' }} />);
    expect(container.innerHTML).toBe('');
  });
});

describe('return after save', () => {
  it('goes back to the parent, which says what was saved once, politely', async () => {
    stubSubmit();
    const navigate = vi.fn<PageNavigate>();
    const user = userEvent.setup();
    const { rerender } = render(
      <EachformPageRoutes href={href} navigate={navigate}>
        <EachformPage
          page={{ ...CHECKOUT_PAGE, panel: checkoutPanel() }}
          pageContext={{ jobId: 'job_open' }}
          surface={SURFACE}
        />
      </EachformPageRoutes>,
    );
    await user.type(screen.getByRole('textbox', { name: 'Equipment' }), 'Torque wrench');
    await user.selectOptions(screen.getByRole('combobox', { name: 'Condition' }), 'worn');
    await user.click(screen.getByRole('button', { name: 'Check out equipment' }));
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    expect(navigate).toHaveBeenCalledWith('/custom/equipment', {
      slug: 'equipment',
      path: ['equipment'],
      context: {},
    });
    // The host's router shows the parent (the same route component, another page).
    rerender(
      <EachformPageRoutes href={href} navigate={navigate}>
        <EachformPage
          page={{
            slug: 'equipment',
            title: 'Equipment',
            parents: PARENTS,
            panel: equipmentPanel(),
          }}
          surface={SURFACE}
        />
      </EachformPageRoutes>,
    );
    const status = await screen.findByRole('status');
    await waitFor(() => expect(status.textContent).toContain('Checked out Torque wrench (Worn)'));
    expect(status.getAttribute('aria-live')).toBe('polite');
    await user.click(within(status).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/Checked out/)).toBeNull();
    // Once: showing the page again says nothing.
    cleanup();
    render(
      <EachformPage
        page={{ slug: 'equipment', title: 'Equipment', panel: equipmentPanel() }}
        surface={SURFACE}
      />,
    );
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('says the default when the message has nothing left to say', async () => {
    stubSubmit();
    const navigate = vi.fn<PageNavigate>();
    const user = userEvent.setup();
    render(
      <EachformPageRoutes href={href} navigate={navigate}>
        <EachformPage
          page={{
            ...CHECKOUT_PAGE,
            panel: checkoutPanel({
              ...CHECKOUT,
              done: { page: 'equipment', message: '{equipment}' },
            }),
          }}
          pageContext={{ jobId: 'job_open' }}
          surface={SURFACE}
        />
      </EachformPageRoutes>,
    );
    await user.click(screen.getByRole('button', { name: 'Check out equipment' }));
    await waitFor(() => expect(navigate).toHaveBeenCalled());
    cleanup();
    render(
      <EachformPage
        page={{ slug: 'equipment', title: 'Equipment', panel: equipmentPanel() }}
        surface={SURFACE}
      />,
    );
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Saved.'));
  });

  it('stays on the form without page routes', async () => {
    stubSubmit();
    const user = userEvent.setup();
    render(
      <EachformPage
        page={{ ...CHECKOUT_PAGE, panel: checkoutPanel() }}
        pageContext={{ jobId: 'job_open' }}
        surface={SURFACE}
      />,
    );
    await user.type(screen.getByRole('textbox', { name: 'Equipment' }), 'Drill');
    await user.click(screen.getByRole('button', { name: 'Check out equipment' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Saved.'));
    expect(window.sessionStorage.length).toBe(0);
  });

  it('shows a notice posted for the page on screen', async () => {
    render(
      <EachformPage
        page={{ slug: 'equipment', title: 'Equipment', panel: equipmentPanel() }}
        surface={SURFACE}
      />,
    );
    expect(screen.queryByRole('status')).toBeNull();
    act(() => postPageNotice('equipment', 'Returned Drill'));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Returned Drill'));
  });
});

const doneTree = (done: unknown) => treeWith({ ...CHECKOUT, done }, {});

describe('validating done', () => {
  it('accepts a page, a context and a message naming the form fields', () => {
    const result = validateTree(
      doneTree({
        page: 'equipment',
        context: { jobId: { bind: 'slot.jobId' } },
        message: 'Saved {equipment}',
      }),
    );
    expect(result.ok).toBe(true);
  });

  it.each([
    ['a message naming no field', { page: 'equipment', message: 'Saved {name}' }],
    [
      'a context reading the form',
      { page: 'equipment', context: { jobId: { bind: 'form.equipment' } } },
    ],
    ['a page that is not a slug', { page: 'Equipment' }],
    ['an unknown member', { page: 'equipment', then: 'stay' }],
  ])('refuses %s', (_name, done) => {
    expect(validateTree(doneTree(done)).ok).toBe(false);
  });
});
