# ADR-0038: Board views, and a card's move as a granted transition

- **Status:** proposed; implemented (E5-2). The 50-card board and the policy classification of a
  move are `tentative` (chosen, not yet measured against a real tenant's boards). Numbered 0038:
  0031 is reserved for E6 and 0037 is E5-4's computed values and conditional UI.
- **Date:** 2026-12-05
- **Spec refs:** adaptive experience plan E5-2 and §13 (adding a view kind); ADR-0016
  (feature-owned records), ADR-0018 (transitions), ADR-0027 (change facts), ADR-0029 (plan
  operations), ADR-0030 (live preview), ADR-0035 (field kinds), ADR-0036 (summary views),
  ADR-0037 (computed values and conditional UI)

## Context

Tenants ask Studio for "a board of issues by status": cards in columns by a choice field, moved by
dragging. A board looks like presentation, but every card is one gesture away from a write: a drag
changes a record. Until now the only way a page changed one state field was an action form's
transition step (ADR-0018), which the host authorizes per record with the access class's
`transition` operation and its roles, and which change facts already understand.

Three things must hold. The host owns identity, authorization and commits: the browser may name a
card and a column, never decide that the move is allowed. A refused move must never look as if it
stuck. And a board must be usable without a pointer and by a screen reader.

## Decision

1. **Plan** (`boardView`): a view of kind `board` over one of the plan's collections, with a
   list's `where`, `sort` and `links`, `groupBy` (a string `enum` field that is not the anchor),
   `fields` (1-5 record fields; the first is the card's title, the rest show with their
   field-kind formats; no computed values or conditions yet, `plan.board.field`),
   `options` (column labels), `moves` (`{ from: [values], to }`, at most 12) and `columnLimit`
   (1-20, default 6). Columns follow the field's declared order, labelled by `options`, else as
   the plan's forms and lists label the field, else in words. Without `moves` it is read only.
   The checker (`check-board-views.ts`) runs where, sort, fields and links through the list
   checks, then: `plan.board.field`, `plan.board.group_field`, `plan.board.options`, `plan.board.move` (unknown
   values, `to` among `from`, two moves to one column), `plan.board.transition` (moves need the
   access class's `transition` on the surface), `plan.board.limit` (catalog `boardColumns`,
   `boardMoves`; two boards per page), plus `plan.view.unsupported` and `plan.access.*`.
2. **Tree** (`board` node): one list query (`limit` 50, the catalog's list limit) and a `board`
   node with its `id` (a trigger id, unique with forms), `source`, `field`, `columns`, `title`,
   `fields`, `links`, `moves` and `columnLimit`. The semantic checks (Rust and TS, shared
   fixtures) refuse a board over an aggregate or a record source, inside a list or a form, with
   unknown or repeated columns, or a move to its own column. Plans without boards lower to the
   same bytes as before.
3. **A move is a transition.** It goes through the page submit route as `move: { record, to }`
   with the board's id as `formId`, no values, and the version the browser saw. The host
   (`page-move.ts`) re-renders the page for the user and requires the card to be on the board as
   rendered now (its list query under `list` and per-record `read`), reads the stored record,
   checks the version (`version_conflict`), requires a declared move from the **stored** value
   (`transition_not_allowed`), authorizes `transition` on the stored anchor (roles, then the
   host's rule: `forbidden`), and writes only the board's field with compare-and-set and the
   idempotency key's attempt tag. Every write and refusal is audited with the trigger
   `{ kind: 'board', id }`. Refusals carry the refreshed page. The served panel tells the browser
   per board whether the actor's role may move cards at all (`boards: { id: { canMove } }`), so
   a read-only board says so instead of offering moves that will fail; the server re-checks
   every move regardless. The runtime grants the page `transition` on the board's collection
   only when the board declares moves (management's revision contents list it too).
4. **Browser** (`BoardView`, `DefaultBoard`, `Board` in `defaultComponents`, host-mappable): a
   move shows at once (the card in its new column, marked pending), then submits; a refusal puts
   the card where the refreshed page says it is, with a plain message by cause ("“Roof hatch”
   changed since the board loaded, so it didn’t move. The board shows where it is now."). Three
   ways to move, all ending in the same call: drag the card's grip (lanes it may go to are
   outlined, the others dimmed with the reason); the keyboard on the grip (Space or Enter picks
   up, Left and Right choose a column, announced with the reason when refused, Space drops,
   Escape cancels, focus follows the card); and a "Move to…" menu button listing every other
   column, refused ones `aria-disabled` with the reason. Columns show counts and fold past
   `columnLimit` behind "Show N more"; a card being moved stays shown. Lanes scroll sideways and
   take most of a phone's width each.
5. **Previews** (ADR-0030): in both previews a move changes only the preview's copy and is
   reported as a dry run ("Would move “X” to Done. Only in this preview."); an undeclared move is
   refused as the host would.
6. **Policy** (change facts): a board's moves are the `transition` operation on its collection
   (`records.operations`, which the Recommended preset permits) **and** each single move
   (`field`, `from`, `to`) is compared with the moves the installed revision already allows,
   through transition steps or other boards. A move no installed page allows is an
   `unclassified` fact (`page.transition`), which every policy reviews; the reason reads "lets
   people move issues records on a board in a way they could not before". A board whose moves
   the feature already allows, over a collection it already lists, is presentation (its labels
   are `page.content`), so Recommended publishes it without review.
7. **Authoring:** a board is added with `addView` (kind `board`) and changed with one operation,
   `setBoard` (grouping, labels, moves, column limit); card fields and the filter reuse
   `setViewFields` and `setViewFilter`. Each inverts exactly. Changelog lines say what changed in
   product terms ("Added a board to Issue queue, grouped by status", "Cards on “Issue queue” can
   now move from “Resolved” to “Open”"). Studio's edit mode chooses the group field, renames
   columns, sets the column limit, makes a board read only, and reorders, hides and shows card
   fields with the existing reorder hook; which moves are allowed is a request to Studio.
   `eachform doctor` warns (EF0157) when a host maps its own List components but not Board.

## Alternatives considered

- **A move as an ordinary update** (`update` on the record with the new value): the browser
  would be choosing the write, `update` is usually broader than "this one state field", and the
  host's roles for state changes (ADR-0018) would not apply. Refused.
- **Classifying every board with moves as reviewed:** safe, but a board over moves the feature
  already makes through its forms adds no new way to change a record; reviewing it would teach
  providers to approve boards blindly. Refused in favour of comparing single moves.
- **Trusting the browser's column for the from-value:** a stale page would move a card from the
  wrong state. The server reads the stored value and refuses a move not declared from it.
- **Counts from a separate aggregate query:** exact counts past 50, but a second scan per page
  and two sources that can disagree mid-move. Deferred: a board shows its first 50 cards and says
  so ("Only the first 50 cards are on this board.").

## Consequences

- A board reads one list query (at most 50 records), so on a large collection counts are of the
  shown cards and the board says it is truncated. Filtering the board (`where`) is the remedy
  until boards page or take an aggregate count.
- Boards in slots are read only: only the page submit route takes moves.
- A card shows record fields as they are. Computed values and conditions (ADR-0037) on cards
  are refused for now: they would need the board's renderer to evaluate them per card, which
  this change does not add.
- The default board adds about 11 KiB to the browser bundle (about 117 KiB with E5-4's
  evaluator; its test bound is now 128 KiB).
- A host that maps its own components gets the default board's behaviour by keeping
  `DefaultBoard` and styling it through the custom properties (the reference app does this), or
  must reimplement the keyboard and menu paths to stay accessible.

## Verification

- `packages/server-sdk/src/page-move.test.ts`: a move writes only the field and is audited;
  `canMove` by role; replay; undeclared, stale, hidden and forbidden moves change nothing.
- `packages/react-sdk/src/board.test.tsx`, `preview-board.test.tsx`: columns, counts, folding,
  disabled reasons, the exact request, rollback with message, keyboard moves with focus,
  Escape, read-only boards; dry-run moves in both previews.
- Rust and TS fixtures (`protocol/fixtures/*/ui-tree/board-*`, `feature-plan/board-*`,
  `page-submit-request/board-move.json`, `slot-response/board.json`, compatibility cases);
  `crates/runtime/tests/collection_pages.rs` (the grant needs `transition`).
- `crates/protocol/tests/change_facts.rs`: `a_board_is_presentation_until_it_allows_a_new_move`.
- `packages/authoring/src/plan/board-views.test.ts` (codes, lowering, determinism, unchanged
  digests), `ops/apply-board.test.ts` (operations, inverses, changelog), six board evals.
- `packages/studio/src/edit-board.test.tsx`; `packages/cli/src/doctor.test.ts` (EF0157).
- E2E `tests/e2e/src/studio-board.e2e.ts`: Studio request, live preview with a dry-run move,
  edit mode, publish under Recommended without review, a supervisor's drag and keyboard move
  persist, a refused drop and a stale move do not stick, the server refuses undeclared moves and
  a technician's, and the board fits 390 px.
