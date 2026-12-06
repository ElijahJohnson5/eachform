/**
 * Eval assertions on boards (ADR-0038): that some board view groups the records the request asked
 * for by the field it named, with the moves it asked for (or none), and what its cards show.
 * Structure only, never wording.
 */

import type { BoardView, FeaturePlan } from '@eachform/protocol';

import { allViews, collectionOf, isBoardView } from '../ops/access.ts';

/** What some board view of the plan must have (every given member). */
export interface BoardMatch {
  readonly page?: string;
  /** A collection name, or `new`: one the base does not have. */
  readonly collection?: string;
  readonly groupBy?: string;
  /** `none`: read only; `some`: at least one move. */
  readonly moves?: 'none' | 'some';
  /** Some move goes from this value (with `moveTo`: to that value). */
  readonly moveFrom?: string;
  readonly moveTo?: string;
  /** The card's title is this record field. */
  readonly titleField?: string;
  /** The cards show this record field (title or not). */
  readonly showsField?: string;
}

export type BoardAssertion = { readonly kind: 'board'; readonly match: BoardMatch };

function matches(view: BoardView, match: BoardMatch, before: FeaturePlan): boolean {
  if (match.collection === 'new') {
    if (collectionOf(before, view.collection) !== undefined) return false;
  } else if (match.collection !== undefined && view.collection !== match.collection) {
    return false;
  }
  if (match.groupBy !== undefined && view.groupBy !== match.groupBy) return false;
  const moves = view.moves ?? [];
  if (match.moves === 'none' && moves.length > 0) return false;
  if (match.moves === 'some' && moves.length === 0) return false;
  if (match.moveFrom !== undefined || match.moveTo !== undefined) {
    const found = moves.some(
      (move) =>
        (match.moveTo === undefined || move.to === match.moveTo) &&
        (match.moveFrom === undefined || move.from.includes(match.moveFrom)),
    );
    if (!found) return false;
  }
  const shown = view.fields.map((field) =>
    'field' in field.value ? field.value.field : undefined,
  );
  if (match.titleField !== undefined && shown[0] !== match.titleField) return false;
  return match.showsField === undefined || shown.includes(match.showsField);
}

/** Why a board assertion does not hold on `after`, or `undefined` when it does. */
export function failedBoardAssertion(
  assertion: BoardAssertion,
  before: FeaturePlan,
  after: FeaturePlan,
): string | undefined {
  const boards = allViews(after).filter(
    (located) =>
      isBoardView(located.view) &&
      (assertion.match.page === undefined || located.pageId === assertion.match.page),
  );
  const found = boards.some(
    ({ view }) => isBoardView(view) && matches(view, assertion.match, before),
  );
  return found
    ? undefined
    : `no board matches ${JSON.stringify(assertion.match)} (${boards.length} boards)`;
}
