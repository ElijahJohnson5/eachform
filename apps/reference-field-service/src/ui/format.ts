const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

/** Integer cents as US dollars, e.g. 500000 -> "$5,000.00". */
export function formatCents(cents: number): string {
  return usd.format(cents / 100);
}

/** A `YYYY-MM-DD` date as e.g. "Dec 1, 2026" (no time-zone shift). */
export function formatDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  if (y === undefined || m === undefined || d === undefined) return day;
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

export function formatTimestamp(date: Date): string {
  return date.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
    timeZoneName: 'short',
  });
}

const STATUS_LABELS = {
  scheduled: 'Scheduled',
  in_progress: 'In progress',
  completed: 'Completed',
} as const;

export function statusLabel(status: keyof typeof STATUS_LABELS): string {
  return STATUS_LABELS[status];
}

export function kindLabel(kind: 'commercial' | 'standard'): string {
  return kind === 'commercial' ? 'Commercial' : 'Standard';
}

export function roleLabel(role: 'technician' | 'supervisor' | 'admin'): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}
