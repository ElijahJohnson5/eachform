import { cn } from 'cn';
import { MinusIcon, PencilIcon, PlusIcon } from 'lucide-react';

import { describeChanges } from '@/lib/vocabulary.ts';
import type { ChangeSummary } from '@/types/index.ts';

const SIGNS = {
  add: { icon: PlusIcon, label: 'Adds', className: 'bg-synced-soft text-synced' },
  remove: { icon: MinusIcon, label: 'Removes', className: 'bg-halted-soft text-halted' },
  change: { icon: PencilIcon, label: 'Changes', className: 'bg-sunken text-graphite' },
} as const;

/**
 * What a request changes for the tenant, one sentence per change, with a gutter mark per kind
 * (the sentence itself says it, so the mark is hidden from screen readers).
 */
export function ChangeList({
  summary,
  rearranges = false,
  arrangesMenu = false,
}: {
  summary: ChangeSummary;
  /** The request also changes a page's layout (shown in its own section). */
  rearranges?: boolean;
  /** The request also arranges the app's menu (shown in its own section). */
  arrangesMenu?: boolean;
}) {
  const changes = describeChanges(summary);
  if (changes.length === 0) {
    return (
      <p className="text-sm text-graphite">
        {summary.firstPublish
          ? 'Turns the feature on for this tenant, with nothing on its pages yet.'
          : rearranges || arrangesMenu
            ? `The pages, records and permissions are the same as the installed revision; only ${
                rearranges && arrangesMenu
                  ? 'a page’s layout and the app’s menu change'
                  : rearranges
                    ? 'a page’s layout changes'
                    : 'the app’s menu changes'
              } (below).`
            : 'Nothing people see changes: the pages, records and permissions are the same as the installed revision.'}
      </p>
    );
  }
  return (
    <ol className="grid">
      {changes.map(({ key, sentence, sign }) => {
        const { icon: Icon, label, className } = SIGNS[sign];
        return (
          <li
            key={key}
            className="grid grid-cols-[1.75rem_minmax(0,1fr)] items-start gap-3 border-b border-rule/70 py-2.5 last:border-b-0"
          >
            <span
              className={cn('mt-0.5 flex size-6 items-center justify-center rounded-md', className)}
              title={label}
              aria-hidden
            >
              <Icon className="size-3.5" />
            </span>
            <span className="text-[0.95rem] leading-relaxed text-pretty">{sentence}</span>
          </li>
        );
      })}
    </ol>
  );
}
