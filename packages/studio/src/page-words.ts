// How Studio names the page it was opened on: what the host said it is ("job page"), as it
// reads after "this", or just "page".

import type { StudioEntry } from './store.ts';

/** "job page", or "page" when the host did not say what the page is. */
export function pageWord(entry: StudioEntry): string {
  const page = entry.page?.trim();
  return page ? page : 'page';
}

/** "this job page", or "this page". */
export function thisPage(entry: StudioEntry): string {
  return `this ${pageWord(entry)}`;
}

/** The first letter in upper case ("This job page"). */
export function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
