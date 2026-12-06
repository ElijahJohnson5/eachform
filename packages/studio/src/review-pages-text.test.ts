import { describe, expect, it } from 'vitest';

import { changeText } from './review-text.ts';
import type { Review, ReviewWords } from './review-text.ts';

const words: ReviewWords = { provider: 'FieldOps', roles: {} };

const review: Review = {
  version: '1.1.0',
  description: null,
  pages: [
    {
      id: 'equipment',
      slug: 'equipment',
      title: 'Equipment',
      navigation: 'Equipment',
      audience: null,
    },
    {
      id: 'checkout',
      slug: 'equipment-checkout',
      title: 'Check out equipment',
      navigation: null,
      audience: null,
    },
  ],
  collections: [],
  permissions: [],
  hostDecides: true,
};

describe('child pages and return after save in the review (ADR-0039)', () => {
  it('says which page a page sits under', () => {
    expect(
      changeText(
        { kind: 'page_parent', subject: 'checkout', before: null, after: 'equipment' },
        review,
        words,
      ),
    ).toBe(
      'Puts “Check out equipment” under “Equipment”: its address and breadcrumbs start there.',
    );
    expect(
      changeText(
        { kind: 'page_parent', subject: 'checkout', before: 'equipment', after: null },
        review,
        words,
      ),
    ).toBe('“Check out equipment” is no longer under “Equipment”.');
  });

  it('says where a form goes after saving and what it says there', () => {
    const after = [{ page: 'equipment', message: 'Checked out {equipment}' }];
    expect(
      changeText({ kind: 'page_done', subject: 'checkout', before: [], after }, review, words),
    ).toBe(
      'After saving, “Check out equipment” returns to “Equipment” and says “Checked out {equipment}”.',
    );
    expect(
      changeText(
        { kind: 'page_done', subject: 'checkout', before: after, after: [] },
        review,
        words,
      ),
    ).toBe('After saving, “Check out equipment” stays on its form.');
  });
});
