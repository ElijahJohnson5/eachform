/**
 * Board views (ADR-0038): what the plan checker accepts and refuses, and what they lower to.
 */

import { parseDocument } from '@eachform/protocol';
import type { BoardView, CapabilityCatalog, UiTree } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { choiceWords } from '../ops/describe.ts';
import { checkStorage, codes, notes, pageOf, STORAGE_HOST } from './check-test-support.ts';
import type { Plan } from './check-test-support.ts';
import { checkPlan } from './check.ts';
import { columnWords } from './lower-board.ts';
import { lowerPlan } from './lower.ts';
import { storageHost, storagePlan } from './test-plans.ts';
import type { StorageHost } from './test-plans.ts';

/** The test host offering boards, its job-anchored class granting `transition` to supervisors. */
function boardCatalog(catalog: CapabilityCatalog, transition = true): void {
  const storage = catalog.storage;
  if (!storage) return;
  storage.viewKinds = [...storage.viewKinds, 'board'].toSorted();
  storage.limits['boardColumns'] = 12;
  storage.limits['boardMoves'] = 12;
  const job = storage.surfaces['custom.page']?.accessClasses['job-anchored'];
  if (job && transition) {
    job.operations = ['create', 'list', 'read', 'transition', 'update'];
    job.roles = { ...job.roles, transition: ['supervisor'] };
  }
}

const BOARD_HOST: StorageHost = storageHost((catalog) => boardCatalog(catalog));

/** Notes get a `stage` choice; `job-notes` starts with a board of notes by stage. */
function board(plan: Plan, edit: (view: BoardView) => void = () => undefined): void {
  const record = notes(plan).record;
  record.properties['stage'] = { type: 'string', enum: ['todo', 'in_progress', 'done'] };
  const view: BoardView = {
    id: 'flow',
    kind: 'board',
    title: 'Notes by stage',
    collection: 'notes',
    groupBy: 'stage',
    where: { jobId: { context: 'jobId' } },
    fields: [
      { label: 'Title', value: { field: 'title' } },
      { label: 'Priority', value: { field: 'priority' } },
    ],
    options: { done: 'Done' },
    moves: [
      { from: ['todo'], to: 'in_progress' },
      { from: ['in_progress'], to: 'done' },
    ],
    links: [{ label: 'Edit', page: 'note-edit', context: { recordId: { record: 'id' } } }],
  };
  edit(view);
  const page = pageOf(plan, 'job-notes');
  page.views = [view, ...(page.views ?? [])];
}

const AT = '/pages/job-notes/views/0';
const check = (edit?: (view: BoardView) => void, host: StorageHost = BOARD_HOST) =>
  checkStorage((plan) => board(plan, edit), host);

describe('board view checks', () => {
  it('accepts a board by a choice field with moves its access class grants', () => {
    expect(codes(check())).toEqual([]);
    expect(codes(check((view) => delete view.moves))).toEqual([]);
  });

  it('groups by a choice field that is not the anchor', () => {
    expect(codes(check((view) => (view.groupBy = 'title')))).toEqual([
      `plan.board.group_field ${AT}/groupBy`,
    ]);
    expect(codes(check((view) => (view.groupBy = 'nowhere')))).toEqual([
      `plan.board.group_field ${AT}/groupBy`,
    ]);
    const result = check((view) => (view.groupBy = 'jobId'));
    expect(codes(result)).toEqual([`plan.board.group_field ${AT}/groupBy`]);
    expect(result.diagnostics[0]?.alternative).toContain('stage');
  });

  it('refuses unknown labels, moves between unknown values, and moves that do not move', () => {
    expect(codes(check((view) => (view.options = { gone: 'Gone' })))).toEqual([
      `plan.board.options ${AT}/options`,
    ]);
    const result = check((view) => {
      view.moves = [
        { from: ['todo', 'archived'], to: 'done' },
        { from: ['done'], to: 'done' },
        { from: ['todo'], to: 'in_progress' },
        { from: ['done'], to: 'in_progress' },
      ];
    });
    expect(codes(result)).toEqual([
      `plan.board.move ${AT}/moves/0`,
      `plan.board.move ${AT}/moves/1/from`,
      `plan.board.move ${AT}/moves/1/to`,
      `plan.board.move ${AT}/moves/3/to`,
    ]);
  });

  it('needs transition for moves, and list for the board itself', () => {
    const noTransition = storageHost((catalog) => boardCatalog(catalog, false));
    expect(codes(check(undefined, noTransition))).toEqual([`plan.board.transition ${AT}/moves`]);
    expect(codes(check((view) => delete view.moves, noTransition))).toEqual([]);
    const noList = storageHost((catalog) => {
      boardCatalog(catalog);
      const job = catalog.storage?.surfaces['custom.page']?.accessClasses['job-anchored'];
      if (job) job.operations = ['create', 'read', 'transition', 'update'];
    });
    expect(codes(check(undefined, noList))).toContain(`plan.access.operation ${AT}/kind`);
  });

  it('checks its filter, sort and fields like a list of the same records', () => {
    const result = check((view) => {
      view.where = { title: { const: 'x' } };
      view.sort = { field: 'tags' };
      view.fields = [{ label: 'Nowhere', value: { field: 'nowhere' } }];
    });
    expect(codes(result)).toEqual([
      `plan.query.not_indexed ${AT}/where/title`,
      `plan.sort.field ${AT}/sort/field`,
      `plan.field.unknown ${AT}/fields/0/value/field`,
    ]);
  });

  it('keeps a card to record fields as they are: no computed values or conditions', () => {
    const result = check((view) => {
      view.fields = [
        { label: 'Title', value: { field: 'title' } },
        {
          label: 'Age',
          value: { compute: { daysBetween: [{ record: 'createdAt' }, { today: true }] } },
        },
        {
          label: 'Status',
          value: { field: 'status' },
          visibleWhen: { field: 'status', oneOf: ['done'] },
        },
      ];
    });
    expect(codes(result)).toEqual(
      expect.arrayContaining([
        `plan.board.field ${AT}/fields/1`,
        `plan.board.field ${AT}/fields/2`,
      ]),
    );
  });

  it('keeps to the catalog’s columns, moves and boards per page', () => {
    const tight = storageHost((catalog) => {
      boardCatalog(catalog);
      if (catalog.storage) {
        catalog.storage.limits['boardColumns'] = 2;
        catalog.storage.limits['boardMoves'] = 1;
      }
    });
    expect(codes(check(undefined, tight))).toEqual([
      `plan.board.limit ${AT}/groupBy`,
      `plan.board.limit ${AT}/moves`,
    ]);
    const three = checkStorage((plan) => {
      board(plan);
      const page = pageOf(plan, 'job-notes');
      const first = page.views?.[0];
      if (first?.kind !== 'board') throw new Error('no board');
      page.views = [first, { ...first, id: 'b2' }, { ...first, id: 'b3' }];
    }, BOARD_HOST);
    expect(codes(three)).toContain('plan.board.limit /pages/job-notes/views');
  });

  it('is refused by a catalog that does not offer boards', () => {
    expect(codes(check(undefined, STORAGE_HOST))).toEqual(
      expect.arrayContaining([`plan.view.unsupported ${AT}/kind`]),
    );
  });
});

function lowered() {
  const plan = storagePlan(BOARD_HOST);
  board(plan);
  const result = checkPlan({ plan, catalog: BOARD_HOST.catalog, contract: BOARD_HOST.contract });
  expect(codes(result)).toEqual([]);
  return lowerPlan(plan, BOARD_HOST.catalog);
}

function treeOf(text: string): UiTree {
  return parseDocument('ui-tree', new TextEncoder().encode(text));
}

describe('board view lowering', () => {
  it('lowers into one list query and a board node with columns in the field’s order', () => {
    const text = lowered().files.find((file) => file.path === 'pages/job-notes.json')?.text ?? '';
    const tree = treeOf(text);
    expect(tree.data['flow']).toEqual({
      query: { collection: 'notes', where: { jobId: { bind: 'slot.jobId' } }, limit: 50 },
    });
    expect(Reflect.get(tree.root, 'children')[0]).toEqual({
      type: 'stack',
      gap: 'md',
      children: [
        { type: 'text', value: 'Notes by stage', tone: 'strong' },
        {
          type: 'board',
          id: 'flow',
          source: 'flow',
          field: 'stage',
          columns: [
            { value: 'todo', label: 'Todo' },
            { value: 'in_progress', label: 'In progress' },
            { value: 'done', label: 'Done' },
          ],
          title: { bind: 'item.body.title' },
          fields: [{ label: 'Priority', value: { bind: 'item.body.priority' } }],
          links: [{ label: 'Edit', page: 'note-edit', context: { recordId: { bind: 'item.id' } } }],
          moves: [
            { from: ['todo'], to: 'in_progress' },
            { from: ['in_progress'], to: 'done' },
          ],
        },
      ],
    });
  });

  it('labels columns from the plan’s forms when the board does not', () => {
    const plan = storagePlan(BOARD_HOST);
    board(plan, (view) => {
      view.groupBy = 'state';
      delete view.options;
      delete view.moves;
    });
    const text =
      lowerPlan(plan, BOARD_HOST.catalog).files.find((f) => f.path === 'pages/job-notes.json')
        ?.text ?? '';
    const node = Reflect.get(treeOf(text).root, 'children')[0].children[1];
    expect(node.columns).toEqual([
      { value: 'open', label: 'Open' },
      { value: 'closed', label: 'Closed' },
    ]);
  });

  it('words unlabelled columns like Studio does', () => {
    for (const value of ['in_progress', 'todo', 'Done', 'on-hold', '_']) {
      expect(columnWords(value)).toBe(choiceWords(value));
    }
  });

  it('lowers to the same bytes every time', () => {
    const [first, second] = [lowered(), lowered()];
    expect(second.files).toEqual(first.files);
    expect(second.manifestDigest).toBe(first.manifestDigest);
  });

  it('leaves the lowering of plans without boards unchanged', () => {
    const plan = storagePlan(BOARD_HOST);
    const before = lowerPlan(plan, BOARD_HOST.catalog);
    const original = lowerPlan(storagePlan(STORAGE_HOST), STORAGE_HOST.catalog);
    expect(before.files.map((file) => file.text)).toEqual(original.files.map((file) => file.text));
    board(plan);
    const after = lowerPlan(plan, BOARD_HOST.catalog);
    for (const file of before.files) {
      if (['pages/job-notes.json', 'manifest.json', 'storage.json'].includes(file.path)) continue;
      expect(after.files.find((other) => other.path === file.path)?.text).toBe(file.text);
    }
  });
});
