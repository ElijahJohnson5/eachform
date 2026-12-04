// Feature pages with record forms and links (slice 4, ADR-0016): link rendering through the host
// `Link` (and the plain-text default), page form submits to the page submit route (create
// without a version, edit with one), the refreshed panel, the page refusals, and keyboard use.

// `then` is the wire name of a `when` node's branch; these objects are never awaited.
/* oxlint-disable unicorn/no-thenable */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LinkProps } from './components.tsx';
import { EachformPage } from './eachform-page.tsx';
import type { EachformErrorEvent } from './events.ts';
import { DIAGNOSTIC_ID, asRecord, treeWith } from './test-fixtures.ts';
import { json, problem, refreshedAnswer } from './test-harness.ts';
import { isPlainObject } from './validate.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SURFACE = 'custom.page';

const QUERY = {
  query: { collection: 'equipment', where: { jobId: { bind: 'slot.jobId' } }, limit: 50 },
};

const LIST = {
  type: 'list',
  items: { bind: 'data.equipment.items' },
  item: {
    type: 'stack',
    children: [
      { type: 'text', value: { bind: 'item.body.name' } },
      {
        type: 'link',
        label: 'Edit',
        page: 'equipment-edit',
        context: {
          recordId: { bind: 'item.id' },
          count: { bind: 'item.body.count' },
          ok: { bind: 'item.body.ok' },
          missing: { bind: 'item.body.nothing' },
          nested: { bind: 'item.body' },
        },
      },
    ],
  },
};

const CREATE_FORM = {
  type: 'form',
  id: 'add',
  submit: { createRecord: { collection: 'equipment', set: { jobId: { bind: 'slot.jobId' } } } },
  children: [{ type: 'input', name: 'name', label: 'Name', inputType: 'text', maxLength: 120 }],
  submitLabel: 'Add equipment',
};

function row(id: string, name: string): Record<string, unknown> {
  return asRecord({ id, version: 1, name, count: 2, ok: true, jobId: 'job_1' });
}

function listPanel(names: readonly string[]): Record<string, unknown> {
  return {
    feature: 'equipment-management',
    panelId: 'job-equipment',
    diagnosticId: DIAGNOSTIC_ID,
    tree: treeWith({ type: 'stack', children: [LIST, CREATE_FORM] }, { equipment: QUERY }),
    data: {
      equipment: {
        items: names.map((name, i) => row(`r${String(i + 1)}`, name)),
        truncated: false,
      },
    },
  };
}

const EDIT_TREE = treeWith(
  {
    type: 'form',
    id: 'view',
    submit: { saveRecord: { collection: 'equipment', id: { bind: 'slot.recordId' } } },
    children: [
      {
        type: 'input',
        name: 'name',
        label: 'Name',
        inputType: 'text',
        maxLength: 120,
        value: { bind: 'data.view.body.name' },
      },
    ],
    submitLabel: 'Save equipment',
  },
  { view: { record: { collection: 'equipment', id: { bind: 'slot.recordId' } } } },
);

function editPanel(): Record<string, unknown> {
  return {
    feature: 'equipment-management',
    panelId: 'equipment-edit',
    diagnosticId: DIAGNOSTIC_ID,
    tree: EDIT_TREE,
    data: { view: asRecord({ id: 'r1', version: 4, name: 'Inverter' }) },
  };
}

function pageData(slug: string, panel: unknown) {
  return { slug, title: 'Equipment', panel };
}

/** A fake `fetch` answering the page submit route from a queue; records URLs and bodies. */
function routes(...answers: Response[]) {
  const calls: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : 'null');
    calls.push({
      url: typeof url === 'string' ? url : url instanceof URL ? url.href : url.url,
      body: isPlainObject(body) ? { ...body } : {},
      headers: new Headers(init?.headers),
    });
    const next = answers.shift();
    if (next === undefined) throw new Error('no answer queued');
    return next;
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, calls };
}

function HostLink({ slug, context, children }: LinkProps): ReactNode {
  const query = new URLSearchParams(
    Object.entries(context).map(([key, value]) => [key, String(value)]),
  );
  return <a href={`/custom/${encodeURIComponent(slug)}?${query.toString()}`}>{children}</a>;
}

describe('links on a page', () => {
  it('render through the host Link with the evaluated scalar context', () => {
    const seen: LinkProps[] = [];
    function Spy(props: LinkProps): ReactNode {
      seen.push(props);
      return <HostLink {...props} />;
    }
    render(
      <EachformPage
        page={pageData('equipment', listPanel(['Inverter', 'Panel']))}
        pageContext={{ jobId: 'job_1' }}
        surface={SURFACE}
        components={{ Link: Spy }}
      />,
    );
    const links = screen.getAllByRole('link', { name: 'Edit' });
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute('href')).toBe(
      '/custom/equipment-edit?recordId=r1&count=2&ok=true',
    );
    // null (missing) and structured values are left out of the context.
    expect(seen[0]).toMatchObject({
      slug: 'equipment-edit',
      context: { recordId: 'r1', count: 2, ok: true },
      children: 'Edit',
    });
    expect(Object.keys(seen[0]?.context ?? {})).toEqual(['recordId', 'count', 'ok']);
  });

  it('render as plain text without a host Link', () => {
    render(
      <EachformPage
        page={pageData('equipment', listPanel(['Inverter']))}
        pageContext={{ jobId: 'job_1' }}
        surface={SURFACE}
      />,
    );
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByText('Edit')).toBeDefined();
  });
});

describe('page forms', () => {
  it('create a record through the page submit route, without a version, and show the refreshed page', async () => {
    const { calls } = routes(refreshedAnswer(listPanel(['Inverter', 'Battery'])));
    const user = userEvent.setup();
    render(
      <EachformPage
        page={pageData('equipment', listPanel(['Inverter']))}
        pageContext={{ jobId: 'job_1' }}
        surface={SURFACE}
      />,
    );
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Battery');
    await user.click(screen.getByRole('button', { name: 'Add equipment' }));
    await screen.findByText('Battery');
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe('/api/eachform/page-submit');
    expect(call?.headers.get('x-eachform-request')).toBe('1');
    const { idempotencyKey, ...rest } = call?.body ?? {};
    expect(idempotencyKey).toMatch(/^[0-9a-f]{32}$/);
    expect(rest).toEqual({
      surface: SURFACE,
      slug: 'equipment',
      pageContext: { jobId: 'job_1' },
      feature: 'equipment-management',
      pageId: 'job-equipment',
      formId: 'add',
      values: { name: 'Battery' },
    });
    expect(screen.getByRole('status').textContent).toContain('Saved.');
  });

  it('save a record with the version it showed, to a custom submit endpoint', async () => {
    const { calls } = routes(refreshedAnswer(editPanel()));
    const user = userEvent.setup();
    render(
      <EachformPage
        page={pageData('equipment-edit', editPanel())}
        pageContext={{ recordId: 'r1' }}
        surface={SURFACE}
        submitEndpoint="/host/page-submit"
      />,
    );
    const name = screen.getByRole('textbox', { name: 'Name' });
    await user.clear(name);
    await user.type(name, 'New inverter');
    await user.click(screen.getByRole('button', { name: 'Save equipment' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.url).toBe('/host/page-submit');
    expect(calls[0]?.body).toMatchObject({
      slug: 'equipment-edit',
      pageId: 'equipment-edit',
      formId: 'view',
      values: { name: 'New inverter' },
      expectedVersion: 4,
    });
  });

  it.each([
    ['the conflict text on 409', problem(409), /Someone else changed this record/],
    [
      'field errors on 422',
      problem(422, { errors: [{ field: 'name', message: 'Name is taken.' }] }),
      'Name is taken.',
    ],
  ])('shows %s', async (_name, answer, text) => {
    routes(answer);
    const user = userEvent.setup();
    render(
      <EachformPage
        page={pageData('equipment-edit', editPanel())}
        pageContext={{ recordId: 'r1' }}
        surface={SURFACE}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Save equipment' }));
    expect(await screen.findByText(text)).toBeDefined();
  });

  it('marks the field invalid on 422', async () => {
    routes(problem(422, { errors: [{ field: 'name', message: 'Name is taken.' }] }));
    const user = userEvent.setup();
    render(
      <EachformPage
        page={pageData('equipment-edit', editPanel())}
        pageContext={{ recordId: 'r1' }}
        surface={SURFACE}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Save equipment' }));
    await waitFor(() =>
      expect(screen.getByRole('textbox', { name: 'Name' }).getAttribute('aria-invalid')).toBe(
        'true',
      ),
    );
  });

  it('reloads the page through the page route when the refreshed panel is null', async () => {
    const { calls } = routes(
      refreshedAnswer(null),
      json({ page: { slug: 'equipment', title: 'Equipment', panel: listPanel(['Reloaded']) } }),
    );
    const user = userEvent.setup();
    render(
      <EachformPage
        page={pageData('equipment', listPanel(['Inverter']))}
        pageContext={{ jobId: 'job_1' }}
        surface={SURFACE}
      />,
    );
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Battery');
    await user.click(screen.getByRole('button', { name: 'Add equipment' }));
    await screen.findByText('Reloaded');
    expect(calls[1]?.url).toBe('/api/eachform/pages');
    expect(calls[1]?.body).toEqual({
      surface: SURFACE,
      slug: 'equipment',
      pageContext: { jobId: 'job_1' },
    });
  });

  it('shows nothing when the reloaded page is gone (404)', async () => {
    routes(refreshedAnswer(null), problem(404));
    const user = userEvent.setup();
    const { container } = render(
      <EachformPage
        page={pageData('equipment', listPanel(['Inverter']))}
        pageContext={{ jobId: 'job_1' }}
        surface={SURFACE}
      />,
    );
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Battery');
    await user.click(screen.getByRole('button', { name: 'Add equipment' }));
    await waitFor(() => expect(container.textContent).toBe(''));
  });

  it('cannot submit without the page surface', async () => {
    const { fetch } = routes();
    const user = userEvent.setup();
    render(
      <EachformPage
        page={pageData('equipment', listPanel(['Inverter']))}
        pageContext={{ jobId: 'job_1' }}
      />,
    );
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Battery');
    await user.click(screen.getByRole('button', { name: 'Add equipment' }));
    await screen.findByText('This form cannot be submitted here.');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a refreshed panel that a page may not show', async () => {
    const withButton = {
      ...listPanel(['Inverter']),
      tree: treeWith({
        type: 'button',
        id: 'go',
        label: 'Go',
        action: 'jobs.approve',
        input: {},
      }),
      data: {},
    };
    routes(refreshedAnswer(withButton));
    const events: EachformErrorEvent[] = [];
    const user = userEvent.setup();
    render(
      <EachformPage
        page={pageData('equipment', listPanel(['Inverter']))}
        pageContext={{ jobId: 'job_1' }}
        surface={SURFACE}
        onError={(event) => events.push(event)}
      />,
    );
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'Battery');
    await user.click(screen.getByRole('button', { name: 'Add equipment' }));
    await waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({ kind: 'invalid_panel', slot: 'page:equipment' });
    expect(screen.queryByRole('button', { name: 'Go' })).toBeNull();
    expect(screen.getByText('Inverter')).toBeDefined();
  });
});

describe('page refusals', () => {
  it('refuse a form that triggers a host action', () => {
    const events: EachformErrorEvent[] = [];
    const tree = treeWith({
      ...CREATE_FORM,
      submit: { ...CREATE_FORM.submit, thenAction: { name: 'jobs.approve', input: {} } },
    });
    render(
      <EachformPage
        page={pageData('equipment', { ...listPanel([]), tree, data: {} })}
        surface={SURFACE}
        panelErrors="hide"
        onError={(event) => events.push(event)}
      />,
    );
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(events[0]?.message).toContain('page forms cannot trigger host actions');
  });

  it('refuse a button inside a when branch', () => {
    const events: EachformErrorEvent[] = [];
    const tree = treeWith({
      type: 'when',
      test: { truthy: true },
      then: { type: 'button', id: 'go', label: 'Go', action: 'jobs.approve', input: {} },
    });
    render(
      <EachformPage
        page={pageData('equipment', { ...listPanel([]), tree, data: {} })}
        surface={SURFACE}
        onError={(event) => events.push(event)}
      />,
    );
    expect(screen.queryByRole('button')).toBeNull();
    expect(events[0]?.message).toContain('page trees cannot have buttons');
  });
});

describe('keyboard', () => {
  it('fills and submits a page form with the keyboard alone', async () => {
    const { calls } = routes(refreshedAnswer(listPanel(['Inverter', 'Battery'])));
    const user = userEvent.setup();
    render(
      <EachformPage
        page={pageData('equipment', listPanel(['Inverter']))}
        pageContext={{ jobId: 'job_1' }}
        surface={SURFACE}
        components={{ Link: HostLink }}
      />,
    );
    // Tab order: the row's link, the labelled field, then the submit button.
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Edit' }));
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('textbox', { name: 'Name' }));
    await user.keyboard('Battery');
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add equipment' }));
    await user.keyboard('{Enter}');
    await screen.findByText('Battery');
    expect(calls[0]?.body['values']).toEqual({ name: 'Battery' });
  });
});
