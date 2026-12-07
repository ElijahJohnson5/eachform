import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { FeatureNotes } from './feature-notes.tsx';

afterEach(cleanup);

describe('FeatureNotes', () => {
  it('lists the notes in the order given, with who added them', () => {
    render(
      <FeatureNotes
        notes={[
          {
            id: 'b',
            body: 'Ship after the audit.',
            author: 'Ada',
            createdAt: '2026-12-06T10:00:00Z',
          },
          {
            id: 'a',
            body: 'Owner: billing team.',
            author: null,
            createdAt: '2026-12-05T10:00:00Z',
          },
        ]}
      />,
    );
    const items = screen.getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining('Ship after the audit.'),
      expect.stringContaining('Owner: billing team.'),
    ]);
    expect(items[0]?.textContent).toContain('Ada,');
    expect(items[1]?.textContent).toContain('A former member,');
  });

  it('shows nothing until a note exists', () => {
    const { container } = render(<FeatureNotes notes={[]} />);
    expect(container.innerHTML).toBe('');
  });
});
