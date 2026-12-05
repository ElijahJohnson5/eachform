/**
 * The request's day for `now.today` (ADR-0037). The host SDK calls this with its own clock's
 * reading and the time zone from the host's trusted context; the browser never supplies either.
 * Pure: the instant is an argument, so tests and the server decide what "now" is.
 */

import type { RequestDay } from './expression-eval.ts';
import { isCalendarDate } from './field-values-dates.ts';

/** Whether `timeZone` is an IANA name this runtime knows. */
export function isKnownTimeZone(timeZone: string): boolean {
  try {
    return new Intl.DateTimeFormat('en', { timeZone }).resolvedOptions().timeZone.length > 0;
  } catch {
    return false;
  }
}

/**
 * The calendar day of `epochMs` in `timeZone`, with the zone it is in. An absent, unknown or
 * over-long zone gives the UTC day (and `timeZone: 'UTC'`), so a misconfigured host still gets a
 * well-defined day rather than a failure.
 */
export function requestDay(epochMs: number, timeZone?: string): RequestDay {
  const utc = (): RequestDay => ({
    today: new Date(epochMs).toISOString().slice(0, 10),
    timeZone: 'UTC',
  });
  if (timeZone === undefined || timeZone === 'UTC' || timeZone.length > 64) return utc();
  if (!/^[A-Za-z][A-Za-z0-9_+/-]*$/u.test(timeZone) || !isKnownTimeZone(timeZone)) return utc();
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(epochMs));
  const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const today = `${part('year').padStart(4, '0')}-${part('month')}-${part('day')}`;
  return isCalendarDate(today) ? { today, timeZone } : utc();
}
