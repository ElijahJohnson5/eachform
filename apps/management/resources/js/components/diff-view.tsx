import { cn } from 'cn';
import { useMemo } from 'react';

import { Badge } from '@/components/ui/badge';
import { diffBundles, hunks } from '@/lib/diff.ts';
import type { DiffLine, FileDiff } from '@/lib/diff.ts';

const STATUS_VARIANT = {
  added: 'success',
  removed: 'destructive',
  changed: 'info',
  unchanged: 'secondary',
} as const;

/** Line diff of two revisions' files, unchanged files collapsed. */
export function DiffView({
  base,
  head,
}: {
  base: Readonly<Record<string, string>>;
  head: Readonly<Record<string, string>>;
}) {
  const files = useMemo(() => diffBundles(base, head), [base, head]);
  const changed = files.filter((file) => file.status !== 'unchanged');
  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted-foreground">
        {changed.length === 0
          ? 'The two revisions have identical files.'
          : `${changed.length} of ${files.length} files differ.`}
      </p>
      {files.map((file) => (
        <FileDiffView key={file.path} file={file} />
      ))}
    </div>
  );
}

function FileDiffView({ file }: { file: FileDiff }) {
  return (
    <details open={file.status !== 'unchanged'} className="rounded-lg ring-1 ring-foreground/10">
      <summary className="flex cursor-pointer items-center gap-2 bg-muted/50 px-3 py-2 text-sm">
        <span className="font-mono">{file.path}</span>
        <Badge variant={STATUS_VARIANT[file.status]}>{file.status}</Badge>
        {file.lines !== null && file.status !== 'unchanged' && (
          <span className="text-xs">
            <span className="text-emerald-700">+{file.added}</span>{' '}
            <span className="text-destructive">−{file.removed}</span>
          </span>
        )}
      </summary>
      {file.lines === null ? (
        <p className="p-3 text-sm text-muted-foreground">Too large to diff line by line.</p>
      ) : file.status === 'unchanged' ? null : (
        <table
          className="w-full border-collapse font-mono text-xs"
          aria-label={`Changes in ${file.path}`}
        >
          <tbody>
            {hunks(file.lines).map((hunk, index) =>
              hunk.kind === 'folded' ? (
                // oxlint-disable-next-line react/no-array-index-key -- hunks have no identity
                <tr key={index} className="bg-muted/40 text-muted-foreground">
                  <td colSpan={4} className="px-3 py-0.5">
                    … {hunk.count} unchanged {hunk.count === 1 ? 'line' : 'lines'}
                  </td>
                </tr>
              ) : (
                hunk.lines.map((line) => (
                  <Row key={`${line.oldNumber ?? ''}:${line.newNumber ?? ''}`} line={line} />
                ))
              ),
            )}
          </tbody>
        </table>
      )}
    </details>
  );
}

function Row({ line }: { line: DiffLine }) {
  const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' ';
  return (
    <tr
      data-kind={line.kind}
      className={cn(
        line.kind === 'add' && 'bg-emerald-50 dark:bg-emerald-950/30',
        line.kind === 'del' && 'bg-red-50 dark:bg-red-950/30',
      )}
    >
      <td className="w-10 px-2 text-right text-muted-foreground select-none">
        {line.oldNumber ?? ''}
      </td>
      <td className="w-10 px-2 text-right text-muted-foreground select-none">
        {line.newNumber ?? ''}
      </td>
      <td
        className="w-4 select-none"
        aria-label={line.kind === 'same' ? undefined : line.kind === 'add' ? 'added' : 'removed'}
      >
        {sign}
      </td>
      <td className="pr-3 whitespace-pre-wrap">{line.text}</td>
    </tr>
  );
}
