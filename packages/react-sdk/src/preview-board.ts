// A board move in a page preview (ADR-0038, E4): the card's field changes in the preview's copy
// only, and the move is reported as a dry run ("Would move “Leaking tap” to Done."). Like the
// host, it moves only a card the board shows, along a move the board declares for its value.

import { boardRecords, collectBoards, columnLabel, moveDeclared } from './board-model.ts';
import type { SubmitOutcome } from './client-types.ts';
import { evaluate, toScalar } from './expressions.ts';
import type { JsonObject } from './json.ts';
import { PREVIEW_IDEMPOTENCY_KEY, rejected } from './preview-bind.ts';
import type { PreviewWrite, PreviewWriter } from './preview-bind.ts';
import type { ValidPanel } from './protocol.ts';

/** The status line of a board after a preview move. */
export function previewMoved(title: string, column: string): string {
  return `Would move “${title}” to ${column}. Only in this preview.`;
}

/**
 * Applies a board move to the preview copy and returns the answer to show: the refused outcome,
 * or `null` with the move made (then `moved` holds the status line).
 */
export function applyPreviewMove(
  panel: ValidPanel,
  boardId: string,
  move: { readonly record: string; readonly to: string },
  pageContext: JsonObject,
  writer: PreviewWriter,
  onWrite: ((write: PreviewWrite) => void) | undefined,
): { readonly refused: SubmitOutcome } | { readonly moved: string } {
  const board = collectBoards(panel.tree.root).find((node) => node.id === boardId);
  const source = board === undefined ? undefined : panel.tree.data[board.source];
  if (board === undefined || source === undefined || !('query' in source)) {
    return { refused: rejected('Not part of this preview.') };
  }
  const record = boardRecords(board, panel.data[board.source]).find(
    (item) => item.id === move.record,
  );
  if (record === undefined) return { refused: rejected('The card is not on this board.') };
  if (!moveDeclared(board, record.value, move.to)) {
    return {
      refused: {
        kind: 'rejected',
        idempotencyKey: PREVIEW_IDEMPOTENCY_KEY,
        problem: {
          status: 409,
          code: 'transition_not_allowed',
          detail: 'This board does not move cards that way.',
          fieldErrors: [],
          reasons: [],
        },
      },
    };
  }
  const { collection } = source.query;
  const values = { [board.field]: move.to };
  const saved = writer.save(collection, record.id, values);
  if (!saved) return { refused: rejected('The card is not in this preview.') };
  const scope = { data: panel.data as JsonObject, slot: pageContext, item: record.item };
  const shown = toScalar(evaluate(board.title, scope));
  const title = shown === null || shown === '' ? 'Untitled card' : String(shown);
  const column = columnLabel(board, move.to);
  onWrite?.({ kind: 'move', collection, id: record.id, values, title, column });
  return { moved: previewMoved(title, column) };
}
