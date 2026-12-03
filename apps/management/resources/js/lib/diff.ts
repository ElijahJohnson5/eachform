/**
 * Line diff between two draft revisions, computed in the browser from their source bundles
 * (each at most 1 MiB of text). Myers' algorithm, whose cost grows with the edit distance, with
 * caps on that distance and the line count, so a pathological pair of files costs bounded time
 * and memory: past a cap the file is reported as changed without line detail.
 */

export type DiffKind = 'same' | 'add' | 'del';

export interface DiffLine {
  readonly kind: DiffKind;
  readonly text: string;
  /** 1-based line number in the base revision (`same` and `del`). */
  readonly oldNumber?: number;
  /** 1-based line number in the head revision (`same` and `add`). */
  readonly newNumber?: number;
}

export type FileStatus = 'added' | 'removed' | 'changed' | 'unchanged';

export interface FileDiff {
  readonly path: string;
  readonly status: FileStatus;
  /** `null` when the file is past the diff limits. */
  readonly lines: readonly DiffLine[] | null;
  readonly added: number;
  readonly removed: number;
}

export const DIFF_LIMITS = {
  /** Lines per side of one file. */
  maxLines: 20_000,
  /** Edit distance (inserted plus deleted lines) of one file. */
  maxEdits: 2_000,
} as const;

export function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** Myers diff of two line arrays, or `null` past `maxEdits`. */
export function diffLines(
  base: readonly string[],
  head: readonly string[],
  maxEdits: number = DIFF_LIMITS.maxEdits,
): DiffLine[] | null {
  const n = base.length;
  const m = head.length;
  const limit = Math.min(maxEdits, n + m);
  const offset = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];

  let found = false;
  for (let d = 0; d <= limit && !found; d += 1) {
    // Only diagonals -d-1..d+1 are read back for step d, so keep just those (memory ~ D²).
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]);
      let x = down ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && base[x] === head[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = true;
        break;
      }
    }
  }
  if (!found) return null;

  const reversed: DiffLine[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d -= 1) {
    const snapshot = trace[d];
    const at = d + 1;
    const k = x - y;
    const down = k === -d || (k !== d && snapshot[at + k - 1] < snapshot[at + k + 1]);
    const previousK = down ? k + 1 : k - 1;
    const previousX = snapshot[at + previousK];
    const previousY = previousX - previousK;
    while (x > previousX && y > previousY) {
      reversed.push({ kind: 'same', text: base[x - 1], oldNumber: x, newNumber: y });
      x -= 1;
      y -= 1;
    }
    if (d > 0) {
      if (x === previousX) {
        reversed.push({ kind: 'add', text: head[y - 1], newNumber: y });
      } else {
        reversed.push({ kind: 'del', text: base[x - 1], oldNumber: x });
      }
    }
    x = previousX;
    y = previousY;
  }
  return reversed.toReversed();
}

function fileDiff(path: string, base: string | undefined, head: string | undefined): FileDiff {
  const oldLines = base === undefined ? [] : splitLines(base);
  const newLines = head === undefined ? [] : splitLines(head);
  const status: FileStatus =
    base === undefined
      ? 'added'
      : head === undefined
        ? 'removed'
        : base === head
          ? 'unchanged'
          : 'changed';
  const tooLong = oldLines.length > DIFF_LIMITS.maxLines || newLines.length > DIFF_LIMITS.maxLines;
  const lines = tooLong ? null : diffLines(oldLines, newLines);
  return {
    path,
    status,
    lines,
    added: lines?.filter((line) => line.kind === 'add').length ?? 0,
    removed: lines?.filter((line) => line.kind === 'del').length ?? 0,
  };
}

/** Per-file diffs of two source bundles (path → text), sorted by path. */
export function diffBundles(
  base: Readonly<Record<string, string>>,
  head: Readonly<Record<string, string>>,
): FileDiff[] {
  const paths = [...new Set([...Object.keys(base), ...Object.keys(head)])].toSorted();
  return paths.map((path) => fileDiff(path, base[path], head[path]));
}

/** A run of diff lines to show, or a count of unchanged lines folded away between runs. */
export type Hunk =
  | { readonly kind: 'lines'; readonly lines: readonly DiffLine[] }
  | { readonly kind: 'folded'; readonly count: number };

/** Folds unchanged lines further than `context` lines from a change. */
export function hunks(lines: readonly DiffLine[], context = 3): Hunk[] {
  const keep = lines.map(() => false);
  lines.forEach((line, index) => {
    if (line.kind === 'same') return;
    for (
      let at = Math.max(0, index - context);
      at <= Math.min(lines.length - 1, index + context);
      at += 1
    ) {
      keep[at] = true;
    }
  });
  const out: Hunk[] = [];
  let run: DiffLine[] = [];
  let folded = 0;
  lines.forEach((line, index) => {
    if (keep[index]) {
      if (folded > 0) {
        out.push({ kind: 'folded', count: folded });
        folded = 0;
      }
      run.push(line);
    } else {
      if (run.length > 0) {
        out.push({ kind: 'lines', lines: run });
        run = [];
      }
      folded += 1;
    }
  });
  if (run.length > 0) out.push({ kind: 'lines', lines: run });
  if (folded > 0) out.push({ kind: 'folded', count: folded });
  return out;
}
