import { describe, expect, it } from 'vitest';

import { HOST_DECIDES, audienceText, changeText, operationsText } from './studio-review-text.ts';
import type { Review } from './studio-review-text.ts';

const candidate: Review = {
  version: '1.1.0',
  description: null,
  pages: [
    {
      id: 'equipment-attention',
      title: 'Equipment to service',
      navigation: 'Equipment to service',
      audience: ['supervisor', 'admin'],
    },
  ],
  collections: [],
  permissions: [],
  hostDecides: true,
};

describe('Studio review text', () => {
  it('names the audience and always says that FieldOps decides', () => {
    expect(audienceText(['supervisor', 'admin'])).toBe(
      `Meant for supervisors and administrators. ${HOST_DECIDES}`,
    );
    expect(audienceText(null)).toContain(HOST_DECIDES);
  });

  it('phrases changes in product language', () => {
    expect(
      changeText(
        {
          kind: 'page_title',
          subject: 'equipment-attention',
          before: 'Needs attention',
          after: 'Equipment to service',
        },
        candidate,
      ),
    ).toBe('Renames the page “Needs attention” to “Equipment to service”.');
    expect(
      changeText(
        { kind: 'page_content', subject: 'equipment-attention', before: [], after: ['Status'] },
        candidate,
      ),
    ).toBe('“Equipment to service” shows “Status”.');
    expect(
      changeText(
        { kind: 'page_layout', subject: 'equipment-attention', before: null, after: null },
        candidate,
      ),
    ).toBe(
      'Rearranges “Equipment to service”: the same information, in a different order or layout.',
    );
    expect(
      changeText(
        {
          kind: 'collection_fields',
          subject: 'equipment',
          before: { version: 1 },
          after: { version: 2, added: ['location'] },
        },
        candidate,
      ),
    ).toBe(
      'Adds “location” to equipment records (layout 2). Once records are saved this way, an older revision may not be restorable.',
    );
  });

  it('describes record operations with the job check', () => {
    expect(
      operationsText({
        name: 'equipment',
        description: null,
        accessClass: 'job-anchored',
        anchor: 'jobId',
        fields: [],
        operations: ['create', 'list', 'read', 'update'],
      }),
    ).toBe(
      'People can add, list, open and edit equipment records, each record tied to a job; FieldOps checks the job for every person and record.',
    );
  });
});
