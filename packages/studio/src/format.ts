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

/** An ISO timestamp's day ("Dec 4, 2026"), or `null` for anything else. */
export function formatWhen(timestamp: string | null | undefined): string | null {
  return typeof timestamp === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(timestamp)
    ? formatDay(timestamp.slice(0, 10))
    : null;
}

/** `equipment-management` → `Equipment management`. */
export function humanize(identifier: string): string {
  const sentence = identifier
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[-_.\s]+/)
    .filter((word) => word !== '')
    .map((word) => word.toLowerCase())
    .join(' ');
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

const STUDIO_PREFIX = 'studio-tenant-';

/** A feature's name for people (the Console's rule: a tenant's own feature has no name yet). */
export function featureName(slug: string): string {
  return slug.startsWith(STUDIO_PREFIX) ? 'Your own feature' : humanize(slug);
}

/** Orders `1.10.0` after `1.9.0` (numeric parts; anything else compares as text). */
export function compareVersions(a: string, b: string): number {
  const left = a.split(/[.+-]/);
  const right = b.split(/[.+-]/);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const x = left[index] ?? '0';
    const y = right[index] ?? '0';
    const difference =
      /^\d+$/.test(x) && /^\d+$/.test(y) ? Number(x) - Number(y) : x.localeCompare(y);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}
