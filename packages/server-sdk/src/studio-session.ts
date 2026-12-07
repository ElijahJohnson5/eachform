import type { TrustedContext } from './context.ts';

/**
 * What a request needs of its author beyond using Studio at all: `reader` reads saved drafts
 * (a drafter or a publisher), `drafter` drafts (`canDraft`), `publisher` checks and publishes a
 * saved draft, restores and turns features off or on (`canPublish`).
 */
export type StudioNeed = 'author' | 'reader' | 'drafter' | 'publisher';

/** A one-time Studio session the relay opened for the host's author of a request. */
export interface StudioSession {
  readonly context: TrustedContext;
  /** Whether the host lets this person draft changes (`resolveAuthor`). */
  readonly canDraft: boolean;
  /** Whether the host lets this person publish and restore (`resolveAuthor`). */
  readonly canPublish: boolean;
  readonly token: string;
  readonly signal: AbortSignal;
}
