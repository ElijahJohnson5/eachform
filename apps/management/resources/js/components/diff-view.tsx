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
      <p className="text-sm text-graphite">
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
    <details
      open={file.status !== 'unchanged'}
      className="group overflow-hidden rounded-lg border border-rule bg-surface"
    >
      <summary className="flex cursor-pointer items-center gap-2 border-rule bg-sunken px-3 py-2 text-sm group-open:border-b">
        <span className="font-mono font-semibold">{file.path}</span>
        <Badge variant={STATUS_VARIANT[file.status]}>{file.status}</Badge>
        {file.lines !== null && file.status !== 'unchanged' && (
          <span className="ml-auto font-mono text-xs">
            <span className="text-synced">+{file.added}</span>{' '}
            <span className="text-halted">−{file.removed}</span>
          </span>
        )}
      </summary>
      {file.lines === null ? (
        <p className="p-3 text-sm text-graphite">Too large to diff line by line.</p>
      ) : file.status === 'unchanged' ? null : (
        <table
          className="w-full border-collapse font-mono text-[0.78rem] leading-relaxed"
          aria-label={`Changes in ${file.path}`}
        >
          <tbody>
            {hunks(file.lines).map((hunk, index) =>
              hunk.kind === 'folded' ? (
                // oxlint-disable-next-line react/no-array-index-key -- hunks have no identity
                <tr key={index} className="bg-sunken/60 text-graphite">
                  <td colSpan={4} className="px-3 py-1 font-sans text-xs">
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
        line.kind === 'add' && 'bg-synced-soft',
        line.kind === 'del' && 'bg-halted-soft',
      )}
    >
      <td className="w-10 px-2 text-right text-graphite select-none">{line.oldNumber ?? ''}</td>
      <td className="w-10 px-2 text-right text-graphite select-none">{line.newNumber ?? ''}</td>
      <td
        className={cn(
          'w-4 select-none',
          line.kind === 'add' && 'text-synced',
          line.kind === 'del' && 'text-halted',
        )}
        aria-label={line.kind === 'same' ? undefined : line.kind === 'add' ? 'added' : 'removed'}
      >
        {sign}
      </td>
      <td className="pr-3 whitespace-pre-wrap">{line.text}</td>
    </tr>
  );
}
