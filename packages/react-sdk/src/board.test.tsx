// Boards on a page (ADR-0038): columns in declared order with counts and empty lanes, cards
// folded at the column limit, moves offered only where the board allows them (the others with
// the reason), an optimistic move that the host confirms, and a refused move that goes back
// with a plain message. Moves by menu and by keyboard; read-only boards.

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { pageFormBody } from './client-requests.ts';
import { EachformPage } from './eachform-page.tsx';
import { DIAGNOSTIC_ID, asRecord, treeWith } from './test-fixtures.ts';
import { deferred, problem, refreshedAnswer } from './test-harness.ts';
import { isPlainObject, validateTree } from './validate.ts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BOARD = {
  type: 'board',
  id: 'issues',
  source: 'issues',
  field: 'status',
  columns: [
    { value: 'open', label: 'Open' },
    { value: 'in_progress', label: 'In progress' },
    { value: 'resolved', label: 'Resolved' },
  ],
  title: { bind: 'item.body.summary' },
  fields: [
    {
      label: 'Severity',
      value: { bind: 'item.body.severity' },
      format: { kind: 'choice', labels: { high: 'High', low: 'Low' } },
    },
  ],
  moves: [
    { from: ['open'], to: 'in_progress' },
    { from: ['open', 'in_progress'], to: 'resolved' },
  ],
  columnLimit: 2,
};

const QUERY = { query: { collection: 'issues', limit: 50 } };

type Issue = readonly [id: string, summary: string, status: string, version?: number];

function panel(
  issues: readonly Issue[],
  extra: Record<string, unknown> = {},
  board: Record<string, unknown> = BOARD,
): Record<string, unknown> {
  return {
    feature: 'issue-board',
    panelId: 'board',
    diagnosticId: DIAGNOSTIC_ID,
    tree: treeWith(board, { issues: QUERY }),
    data: {
      issues: {
        items: issues.map(([id, summary, status, version = 1]) =>
          asRecord({ id, version, summary, status, severity: 'high' }),
        ),
        truncated: false,
      },
    },
    ...extra,
  };
}

function show(value: Record<string, unknown>): void {
  render(
    <EachformPage
      page={{ slug: 'board', title: 'Board', panel: value }}
      pageContext={{}}
      surface="custom.page"
    />,
  );
}

function routes(...answers: (Response | Promise<Response>)[]) {
  const calls: Record<string, unknown>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof globalThis.fetch>(async (_url, init) => {
      const body: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : 'null');
      calls.push(isPlainObject(body) ? body : {});
      const next = answers.shift();
      if (next === undefined) throw new Error('no answer queued');
      return next;
    }),
  );
  return calls;
}

/** The card titles of the lane labelled `name` (an empty lane has no list). */
function laneTitles(name: string): string[] {
  const list = screen.queryByRole('list', { name: new RegExp(`^${name},`) });
  if (list === null) return [];
  return within(list)
    .getAllByRole('listitem')
    .map((item) => item.querySelector('.eachform-board__title')?.textContent ?? '');
}

const ISSUES: readonly Issue[] = [
  ['i1', 'Leaking tap', 'open'],
  ['i2', 'Broken hinge', 'open'],
  ['i3', 'Loose tile', 'open'],
  ['i4', 'Cracked pane', 'resolved'],
];

describe('a board', () => {
  it('validates like the protocol: a board needs a list query of its tree', () => {
    expect(validateTree(treeWith(BOARD, { issues: QUERY })).ok).toBe(true);
    const aggregate = { query: { collection: 'issues', aggregate: { all: { op: 'count' } } } };
    expect(validateTree(treeWith(BOARD, { issues: aggregate }))).toMatchObject({
      ok: false,
      code: 'bad_bind',
    });
  });

  it('shows columns in declared order with counts, folds long columns and labels empty ones', async () => {
    show(panel(ISSUES));
    const titles = [...document.querySelectorAll('.eachform-board__lane-title')].map(
      (node) => node.textContent,
    );
    expect(titles).toEqual(['Open, 3 cards', 'In progress, 0 cards', 'Resolved, 1 card']);
    expect(laneTitles('Open')).toEqual(['Leaking tap', 'Broken hinge']);
    expect(screen.getByText('Nothing here')).toBeDefined();
    expect(screen.getAllByText('High')).toHaveLength(3);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Show 1 more' }));
    expect(laneTitles('Open')).toEqual(['Leaking tap', 'Broken hinge', 'Loose tile']);
    expect(screen.getByRole('button', { name: 'Show fewer' })).toBeDefined();
  });

  it('offers only declared moves; the others say why', async () => {
    show(panel(ISSUES));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move “Cracked pane” to…' }));
    const items = screen.getAllByRole('menuitem');
    expect(items.map((item) => [item.textContent, item.getAttribute('aria-disabled')])).toEqual([
      ['OpenCards in Resolved can’t move to Open.', 'true'],
      ['In progressCards in Resolved can’t move to In progress.', 'true'],
    ]);
    const [first] = items;
    if (first === undefined) throw new Error('no menu items');
    await user.click(first);
    // A disabled item does nothing: the menu stays open and nothing is sent.
    expect(screen.getAllByRole('menuitem')).toHaveLength(2);
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('moves a card at once, then shows the page the host answers', async () => {
    const answer = deferred();
    const calls = routes(answer.promise);
    show(panel(ISSUES));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move “Leaking tap” to…' }));
    await user.click(screen.getByRole('menuitem', { name: /^In progress/ }));
    // Optimistic: already in its new column, marked pending.
    expect(laneTitles('In progress')).toEqual(['Leaking tap']);
    expect(screen.getByText('Moving “Leaking tap” to In progress…')).toBeDefined();
    const { idempotencyKey, ...sent } = calls[0] ?? {};
    expect(idempotencyKey).toMatch(/^[0-9a-f]{32}$/);
    expect(sent).toEqual({
      surface: 'custom.page',
      slug: 'board',
      pageContext: {},
      feature: 'issue-board',
      pageId: 'board',
      formId: 'issues',
      values: {},
      expectedVersion: 1,
      move: { record: 'i1', to: 'in_progress' },
    });
    answer.resolve(
      refreshedAnswer(panel([['i1', 'Leaking tap', 'in_progress', 2], ...ISSUES.slice(1)])),
    );
    await screen.findByText('Moved “Leaking tap” to In progress.');
    expect(laneTitles('In progress')).toEqual(['Leaking tap']);
    expect(laneTitles('Open')).toEqual(['Broken hinge', 'Loose tile']);
  });

  it('puts a refused card back, with the reason, and never looks as if it stuck', async () => {
    routes(problem(403, { code: 'forbidden', detail: 'This request is not allowed.' }));
    show(panel(ISSUES));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move “Leaking tap” to…' }));
    await user.click(screen.getByRole('menuitem', { name: /^Resolved/ }));
    const alert = await screen.findByRole('alert');
    await waitFor(() => {
      expect(alert.textContent).toBe(
        'You’re not allowed to move “Leaking tap” to Resolved. It’s back where it was.',
      );
    });
    expect(laneTitles('Open')).toContain('Leaking tap');
    expect(laneTitles('Resolved')).toEqual(['Cracked pane']);
  });

  it('shows where a stale card really is, from the refreshed page of the refusal', async () => {
    routes(
      problem(409, {
        code: 'transition_not_allowed',
        panel: panel([['i1', 'Leaking tap', 'resolved', 3], ...ISSUES.slice(1)]),
      }),
    );
    show(panel(ISSUES));
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Move “Leaking tap” to…' }));
    await user.click(screen.getByRole('menuitem', { name: /^In progress/ }));
    await screen.findByText(
      '“Leaking tap” changed since the board loaded, so it didn’t move. The board shows where it is now.',
    );
    expect(laneTitles('Resolved')).toEqual(['Leaking tap', 'Cracked pane']);
    expect(laneTitles('In progress')).toEqual([]);
  });

  it('moves by keyboard: pick up, choose a lane (refused ones explained), drop', async () => {
    routes(refreshedAnswer(panel([['i1', 'Leaking tap', 'resolved', 2], ...ISSUES.slice(1)])));
    show(panel(ISSUES));
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Move “Leaking tap”' }).focus();
    await user.keyboard(' ');
    const live = document.querySelector('[aria-live="assertive"]');
    expect(live?.textContent).toMatch(/^Picked up “Leaking tap” in Open\./);
    await user.keyboard('{ArrowLeft}');
    expect(live?.textContent).toBe('Open, where it is now.');
    await user.keyboard('{ArrowRight}{ArrowRight}');
    expect(live?.textContent).toBe('Resolved. Press Space to move it here.');
    await user.keyboard(' ');
    await screen.findByText('Moved “Leaking tap” to Resolved.');
    expect(laneTitles('Resolved')).toEqual(['Leaking tap', 'Cracked pane']);
    // Focus follows the card to its new lane.
    await waitFor(() => {
      expect(document.activeElement?.getAttribute('aria-label')).toBe('Move “Leaking tap”');
    });
  });

  it('cancels a keyboard pick-up with Escape and refuses an undeclared drop', async () => {
    show(panel(ISSUES));
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Move “Cracked pane”' }).focus();
    await user.keyboard(' {ArrowLeft}');
    const live = document.querySelector('[aria-live="assertive"]');
    expect(live?.textContent).toBe('In progress. Cards in Resolved can’t move to In progress.');
    await user.keyboard(' ');
    expect(live?.textContent).toBe('Cards in Resolved can’t move to In progress.');
    await user.keyboard('{Escape}');
    expect(live?.textContent).toBe('Move cancelled. “Cracked pane” stays in Resolved.');
    expect(laneTitles('Resolved')).toEqual(['Cracked pane']);
  });

  it('is read only for an actor who may not move cards, and says so', () => {
    show(panel(ISSUES, { boards: { issues: { canMove: false } } }));
    expect(screen.getByText('You can see this board, but you can’t move its cards.')).toBeDefined();
    expect(screen.queryByRole('button', { name: /^Move/ })).toBeNull();
  });

  it('has no moves at all without `moves`', () => {
    const { moves: _, ...readOnly } = BOARD;
    show(panel(ISSUES, {}, readOnly));
    expect(screen.queryByRole('button', { name: /^Move/ })).toBeNull();
    expect(screen.queryByText(/can’t move its cards/)).toBeNull();
  });

  it('shows a field with no value as a dash, and as "Not set" to screen readers', () => {
    const due = { label: 'Due back', value: { bind: 'item.body.due' } };
    show(panel(ISSUES.slice(0, 1), {}, { ...BOARD, fields: [...BOARD.fields, due] }));
    const value = screen.getByText('Due back').nextElementSibling;
    expect(value?.querySelector('[aria-hidden="true"]')?.textContent).toBe('—');
    expect(value?.textContent).toBe('—Not set');
  });

  it('sends a move only with no values and a well-formed record id and column', () => {
    const base = {
      surface: 'custom.page',
      slug: 'board',
      pageContext: {},
      feature: 'issue-board',
      pageId: 'board',
      formId: 'issues',
      values: {},
      expectedVersion: 1,
    };
    const key = '0123456789abcdef0123456789abcdef';
    expect(pageFormBody({ ...base, move: { record: 'i1', to: 'done' } }, key)).toMatchObject({
      move: { record: 'i1', to: 'done' },
    });
    expect(() =>
      pageFormBody(
        { ...base, values: { status: 'done' }, move: { record: 'i1', to: 'done' } },
        key,
      ),
    ).toThrow('page form submission is malformed');
    expect(() => pageFormBody({ ...base, move: { record: 'i 1', to: 'done' } }, key)).toThrow(
      'page form submission is malformed',
    );
    expect(() => pageFormBody({ ...base, move: { record: 'i1', to: '' } }, key)).toThrow(
      'page form submission is malformed',
    );
  });
});
