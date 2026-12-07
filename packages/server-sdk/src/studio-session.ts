import type { TrustedContext } from './context.ts';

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
