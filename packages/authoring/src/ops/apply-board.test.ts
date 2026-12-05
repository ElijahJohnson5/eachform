// Board operations (ADR-0037): a board is added with addView, changed with setBoard (grouping,
// labels, moves, column limit), setViewFields (card fields) and setViewFilter (which records, their
// order); each says what it did in product words and undoes exactly.
import type { BoardView } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import { apply, applied, errors, issues, lines, roundTrip } from './test-support.ts';
import type { PlanOp } from './types.ts';

const BOARD: BoardView = {
  id: 'flow',
  kind: 'board',
  collection: 'issues',
  groupBy: 'status',
  fields: [
    { label: 'Summary', value: { field: 'summary' } },
    { label: 'Severity', value: { field: 'severity' } },
  ],
  moves: [
    { from: ['open'], to: 'in_progress' },
    { from: ['in_progress'], to: 'resolved' },
  ],
};

const addBoard: PlanOp = { op: 'addView', page: 'issue-queue', view: BOARD, before: 'open' };
const withBoard = () => applied(issues, [addBoard]).plan;

describe('boards', () => {
  it('adds a board with addView and says how it groups and what moves it allows', () => {
    const { forward, inverse } = roundTrip(issues, [addBoard]);
    expect(lines(forward)).toEqual([
      'Added a board to Issue queue, grouped by status',
      'Cards on “Issue queue” can move from “Open” to “In progress”',
      'Cards on “Issue queue” can move from “In progress” to “Resolved”',
    ]);
    expect(inverse).toEqual([{ op: 'removeView', page: 'issue-queue', view: 'flow' }]);
    expect(forward.plan.pages['issue-queue']?.views?.[0]).toEqual(BOARD);
  });

  it('adds and takes away moves edge by edge, and undoes it', () => {
    const op: PlanOp = {
      op: 'setBoard',
      page: 'issue-queue',
      view: 'flow',
      moves: [
        { from: ['open', 'in_progress'], to: 'resolved' },
        { from: ['resolved'], to: 'open' },
      ],
    };
    const { forward, inverse } = roundTrip(withBoard(), [op]);
    expect(lines(forward)).toEqual([
      'Cards on “Issue queue” can now move from “Open” to “Resolved”',
      'Cards on “Issue queue” can now move from “Resolved” to “Open”',
      'Cards on “Issue queue” no longer move from “Open” to “In progress”',
    ]);
    expect(inverse).toEqual([{ ...op, moves: BOARD.moves }]);
  });

  it('makes a board read only and back', () => {
    const op: PlanOp = { op: 'setBoard', page: 'issue-queue', view: 'flow', moves: null };
    const { forward, inverse } = roundTrip(withBoard(), [op]);
    expect(lines(forward)).toEqual(['Made “Issue queue” read only: cards no longer move']);
    expect(forward.plan.pages['issue-queue']?.views?.[0]).not.toHaveProperty('moves');
    expect(inverse).toEqual([{ ...op, moves: BOARD.moves }]);
  });

  it('regroups, relabels and limits columns, and undoes it', () => {
    const op: PlanOp = {
      op: 'setBoard',
      page: 'issue-queue',
      view: 'flow',
      groupBy: 'severity',
      options: { high: 'Urgent' },
      moves: null,
      columnLimit: 3,
    };
    const { forward, inverse } = roundTrip(withBoard(), [op]);
    expect(lines(forward)).toEqual([
      '“Issue queue” is now grouped by severity',
      'Renamed the columns on “Issue queue”',
      'Made “Issue queue” read only: cards no longer move',
      '“Issue queue” now shows 3 cards per column at first',
    ]);
    expect(inverse).toEqual([
      {
        op: 'setBoard',
        page: 'issue-queue',
        view: 'flow',
        groupBy: 'status',
        options: null,
        moves: BOARD.moves,
        columnLimit: null,
      },
    ]);
  });

  it('reorders card fields with setViewFields and filters with setViewFilter', () => {
    const [summary, severity] = BOARD.fields;
    if (!summary || !severity) throw new Error('fields');
    const reorder: PlanOp = {
      op: 'setViewFields',
      page: 'issue-queue',
      view: 'flow',
      fields: [severity, summary],
    };
    const filter: PlanOp = {
      op: 'setViewFilter',
      page: 'issue-queue',
      view: 'flow',
      where: { status: { const: 'open' } },
      sort: { field: 'severity', direction: 'desc' },
    };
    const { inverse } = roundTrip(withBoard(), [reorder, filter]);
    expect(inverse.map((op) => op.op)).toEqual(['setViewFilter', 'setViewFields']);
  });

  it('shows a new field on a board through addField', () => {
    const result = applied(withBoard(), [
      {
        op: 'addField',
        collection: 'issues',
        field: 'area',
        label: 'Area',
        schema: { type: 'string', maxLength: 60 },
        showIn: [{ page: 'issue-queue', view: 'flow' }],
      },
    ]);
    const view = result.plan.pages['issue-queue']?.views?.[0];
    expect(view?.kind === 'board' ? view.fields.at(-1) : undefined).toEqual({
      label: 'Area',
      value: { field: 'area' },
    });
  });

  it('refuses setBoard on a view that is not a board, and moves the checker refuses', () => {
    expect(
      errors(apply(issues, [{ op: 'setBoard', page: 'issue-queue', view: 'open', moves: null }])),
    ).toEqual(['0 ops.view.kind']);
    const result = apply(withBoard(), [
      {
        op: 'setBoard',
        page: 'issue-queue',
        view: 'flow',
        moves: [{ from: ['open'], to: 'archived' }],
      },
    ]);
    expect(errors(result)).toEqual(['0 plan.board.move']);
  });
});
