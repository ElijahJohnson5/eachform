import { describe, expect, it } from 'vitest';

import { pageTitles, problemNext, problemText, tenantNotes, tenantRefusal } from './tenant-text.ts';

const fieldOps = { provider: 'FieldOps' };

/** What every tenant-facing sentence avoids: code, ids, nested asides. */
function plain(text: string): void {
  expect(text).not.toMatch(/[`]|\b[a-z]+\.[a-z_]+\b|\([^)]*\(/);
}

/** A problem's sentence and what to do next, for FieldOps. */
const advice = (code: string): [string, string | undefined] => [
  problemText(code, fieldOps),
  problemNext(code, fieldOps),
];

describe('the tenant-facing refusal text', () => {
  it('says a completion rule is out of reach once, what is kept and who to ask', () => {
    const said = tenantRefusal(
      'plan',
      [
        // The page's warning comes first and is not the reason.
        { code: 'plan.binding.optional_context', severity: 'warning', pointer: '/pages/a' },
        { code: 'authoring.guards_unavailable', severity: 'error', pointer: '/guards' },
        { code: 'plan.guard.field_unknown', severity: 'error', pointer: '/guards/x' },
      ],
      fieldOps,
    );
    expect(said).toEqual({
      text: 'Studio can’t add rules that block an action in the app yet. Your draft is unchanged. Ask FieldOps to add this rule for you, or ask Studio for a page or a list that tracks it instead.',
      details: [],
    });
  });

  it('lists other distinct problems after the first, each said once', () => {
    const said = tenantRefusal(
      'limit',
      [
        { code: 'ops.storage.required_added' },
        { code: 'plan.permission.missing' },
        { code: 'plan.permission.unknown' },
        { code: 'plan.query.not_indexed' },
      ],
      fieldOps,
    );
    expect(said.text).toBe(
      'A field can’t become required once records have been saved without it. Your draft is unchanged. Keep the field optional: a form can still ask for it.',
    );
    expect(said.details).toEqual([
      'The change needs a permission FieldOps doesn’t offer to Studio.',
      'A list can’t sort or filter that way.',
    ]);
  });

  it('covers the common checker codes in plain sentences', () => {
    const codes = [
      'plan.schema',
      'plan.capability.unavailable',
      'plan.capability.not_on_surface',
      'plan.access.unavailable',
      'plan.audience.unknown_role',
      'plan.field.unknown',
      'plan.binding.type_mismatch',
      'plan.binding.missing_required',
      'plan.set.value',
      'plan.view.members',
      'plan.anchor.not_on_surface',
      'plan.context.unsupported',
      'plan.board.move',
      'plan.summary.money',
      'plan.compute.field',
      'plan.condition.field',
      'plan.link.unknown_page',
      'plan.pin.stale_catalog',
      'plan.page.slug_conflict',
      'ops.storage.property_removed',
      'ops.storage.property_changed',
      'ops.storage.collection_removed',
      'ops.storage.index_on_existing_field',
      'ops.storage.access_changed',
      'ops.missing.field',
      'ops.batch.too_long',
      'authoring.feature_changed',
      'something.new',
    ];
    for (const code of codes) plain(problemText(code, fieldOps));
    expect(problemText('plan.pin.stale_contract')).toBe(
      'Your provider updated the app since this conversation started.',
    );
  });

  it('says why a layout of the page was refused, and what to do instead', () => {
    expect(advice('plan.region.block_unknown')).toEqual([
      'The layout has a card this page doesn’t have.',
      'Arrange the page’s own cards, or choose Usual layout and start again.',
    ]);
    expect(advice('plan.region.unavailable')).toEqual([
      'FieldOps doesn’t let Studio rearrange that part of the page.',
      'Ask FieldOps whether they can offer it.',
    ]);
    expect(advice('plan.region.empty')[0]).toBe(
      'The layout has to keep at least one card on the page.',
    );
    expect(advice('plan.region.block_twice')).toEqual([
      'The layout shows the same card twice.',
      undefined,
    ]);
    for (const code of [
      'plan.region.mode',
      'plan.region.view_unknown',
      'plan.region.view_twice',
      'plan.region.view_kind',
      'plan.region.something_new',
    ]) {
      plain(problemText(code, fieldOps));
      expect(problemText(code, fieldOps)).not.toBe(
        'Part of the change didn’t pass Studio’s checks.',
      );
    }
  });

  it('explains turns with no checker problems by why they ended', () => {
    expect(tenantRefusal('unavailable', []).text).toBe(
      'Studio didn’t get an answer this time. Your draft is unchanged. Try again in a moment.',
    );
    expect(tenantRefusal('output', []).text).toMatch(/^Studio couldn’t turn that request/);
    expect(tenantRefusal('limit', []).text).toMatch(/Ask for a smaller change/);
    // Warnings alone never explain a refusal.
    expect(
      tenantRefusal('plan', [{ code: 'plan.permission.unused', severity: 'warning' }]).text,
    ).toMatch(/^Studio couldn’t turn that request/);
  });
});

describe('the tenant-facing notes on a valid draft', () => {
  // Page ids are escaped in pointers (`/` as `~1`).
  const titles = pageTitles({ 'job/inspection': { title: 'Job inspection' } });

  it('names the page and drops warnings only developers act on', () => {
    expect(
      tenantNotes(
        [
          { code: 'plan.binding.optional_context', pointer: '/pages/other/view' },
          { code: 'plan.binding.optional_context', pointer: '/pages/job~1inspection/view' },
          { code: 'plan.binding.optional_context', pointer: '/pages/job~1inspection/view/x' },
          { code: 'plan.permission.unused', pointer: '/permissions/0' },
          { code: 'plan.collection.unused', pointer: '/collections/a' },
          { code: 'plan.audience.excluded', pointer: '/pages/nope/audience' },
        ],
        titles,
        fieldOps,
      ),
    ).toEqual([
      'One page shows one record at a time, so people open it from that record.',
      '“Job inspection” shows one record at a time, so people open it from that record.',
      'FieldOps doesn’t let some of the people a page is meant for open this kind of page, so they won’t see it.',
    ]);
  });
});
