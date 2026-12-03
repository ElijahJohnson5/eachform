import { statusLabel } from './format.ts';

const STYLES = {
  scheduled: 'bg-slate-100 text-slate-700 ring-slate-300',
  in_progress: 'bg-amber-50 text-amber-800 ring-amber-300',
  completed: 'bg-emerald-50 text-emerald-800 ring-emerald-300',
} as const;

export function StatusBadge({ status }: { status: keyof typeof STYLES }) {
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${STYLES[status]}`}
    >
      {statusLabel(status)}
    </span>
  );
}
