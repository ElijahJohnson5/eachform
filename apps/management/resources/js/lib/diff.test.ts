import { describe, expect, it } from 'vitest';

import { DIFF_LIMITS, diffBundles, diffLines, hunks, splitLines } from './diff.ts';
import type { DiffLine } from './diff.ts';

/** Applies a diff to its base: must give the head back exactly. */
function apply(lines: readonly DiffLine[]): { base: string[]; head: string[] } {
  return {
    base: lines.filter((line) => line.kind !== 'add').map((line) => line.text),
    head: lines.filter((line) => line.kind !== 'del').map((line) => line.text),
  };
}

describe('diffLines', () => {
  it('reports a changed line as one deletion and one addition, with line numbers', () => {
    const lines = diffLines(['a', 'b', 'c'], ['a', 'B', 'c']);
    expect(lines).toEqual([
      { kind: 'same', text: 'a', oldNumber: 1, newNumber: 1 },
      { kind: 'del', text: 'b', oldNumber: 2 },
      { kind: 'add', text: 'B', newNumber: 2 },
      { kind: 'same', text: 'c', oldNumber: 3, newNumber: 3 },
    ]);
  });

  it('handles empty sides', () => {
    expect(diffLines([], [])).toEqual([]);
    expect(diffLines([], ['x'])).toEqual([{ kind: 'add', text: 'x', newNumber: 1 }]);
    expect(diffLines(['x'], [])).toEqual([{ kind: 'del', text: 'x', oldNumber: 1 }]);
  });

  it('is a minimal, lossless edit script on random inputs', () => {
    let seed = 7;
    const random = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (let round = 0; round < 200; round += 1) {
      const base = Array.from(
        { length: Math.floor(random() * 30) },
        () => 'abcd'[Math.floor(random() * 4)],
      );
      const head = Array.from(
        { length: Math.floor(random() * 30) },
        () => 'abcd'[Math.floor(random() * 4)],
      );
      const lines = diffLines(base, head);
      expect(lines).not.toBeNull();
      expect(apply(lines!)).toEqual({ base, head });
      // Minimal: edits = n + m - 2 * LCS.
      const lcs = lcsLength(base, head);
      expect(lines!.filter((line) => line.kind !== 'same')).toHaveLength(
        base.length + head.length - 2 * lcs,
      );
    }
  });

  it('gives up past the edit limit instead of running unbounded', () => {
    const base = Array.from({ length: 100 }, (_, index) => `old ${index}`);
    const head = Array.from({ length: 100 }, (_, index) => `new ${index}`);
    expect(diffLines(base, head, 50)).toBeNull();
    expect(diffLines(base, head, 200)).toHaveLength(200);
  });
});

function lcsLength(a: readonly string[], b: readonly string[]): number {
  const row = Array.from({ length: b.length + 1 }, () => 0);
  for (const left of a) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const above = row[j];
      row[j] = left === b[j - 1] ? diagonal + 1 : Math.max(row[j], row[j - 1]);
      diagonal = above;
    }
  }
  return row[b.length];
}

describe('diffBundles', () => {
  it('classifies files and counts lines', () => {
    const diffs = diffBundles(
      { 'feature.json': '{\n  "version": "1.0.0"\n}\n', 'old.md': 'gone\n', 'same.ts': 'x\n' },
      { 'feature.json': '{\n  "version": "1.1.0"\n}\n', 'new.md': 'hello\n', 'same.ts': 'x\n' },
    );
    expect(
      diffs.map(({ path, status, added, removed }) => ({ path, status, added, removed })),
    ).toEqual([
      { path: 'feature.json', status: 'changed', added: 1, removed: 1 },
      { path: 'new.md', status: 'added', added: 1, removed: 0 },
      { path: 'old.md', status: 'removed', added: 0, removed: 1 },
      { path: 'same.ts', status: 'unchanged', added: 0, removed: 0 },
    ]);
  });

  it('does not diff a file past the line limit', () => {
    const long = 'line\n'.repeat(DIFF_LIMITS.maxLines + 1);
    const [diff] = diffBundles({ 'big.md': long }, { 'big.md': `${long}more\n` });
    expect(diff).toMatchObject({ status: 'changed', lines: null });
  });
});

describe('hunks', () => {
  it('folds unchanged lines away from changes', () => {
    const base = splitLines(Array.from({ length: 20 }, (_, index) => `l${index}`).join('\n'));
    const head = base.map((line) => (line === 'l10' ? 'L10' : line));
    const result = hunks(diffLines(base, head) ?? [], 2);
    expect(result.map((hunk) => (hunk.kind === 'folded' ? hunk.count : hunk.lines.length))).toEqual(
      [8, 6, 7],
    );
  });
});
