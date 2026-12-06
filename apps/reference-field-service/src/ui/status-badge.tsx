import { statusLabel } from './format.ts';

const STYLES = {
  scheduled: 'bg-slate-100 text-slate-700 ring-slate-300',
  in_progress: 'bg-amber-50 text-amber-800 ring-amber-300',
  completed: 'bg-emerald-50 text-emerald-800 ring-emerald-300',
} as const;

const BY_VALUE: Readonly<Record<string, string | undefined>> = STYLES;

/** The pill every status badge shares; its colours come from {@link statusColors}. */
export const PILL =
  'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset';

/**
 * The colours of a job status's badge by its stored value (`in_progress`), or `undefined` for
 * any other value: a feature showing a job's status looks like the job page's own badge.
 */
export function statusColors(value: string): string | undefined {
  return Object.hasOwn(BY_VALUE, value) ? BY_VALUE[value] : undefined;
}

export function StatusBadge({ status }: { status: keyof typeof STYLES }) {
  return <span className={`${PILL} ${STYLES[status]}`}>{statusLabel(status)}</span>;
}
