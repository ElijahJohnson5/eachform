'use client';

// "Something on the server changed": one host hook, called after every successful record write
// (a form, a button, a board move) and by Studio when a version goes live, is rolled back or is
// turned off. The SDK already shows the panel it answered with; the hook is for what the host
// renders itself, such as its navigation or a page a router cached. A Next.js host refreshes its
// server components (`router.refresh()`); without a provider nothing happens.

import { createContext, use } from 'react';
import type { ReactNode } from 'react';

/** Why the server's state changed. */
export type ServerStateChange =
  /** A form, button or board move on a panel or page saved. */
  | { readonly kind: 'write'; readonly feature: string }
  /** Studio: a version went live, was rolled back or turned off, so pages may have changed. */
  | { readonly kind: 'live'; readonly feature: string };

export type ServerStateListener = (change: ServerStateChange) => void;

const ServerStateContext = createContext<ServerStateListener | null>(null);

export interface ServerStateProviderProps {
  /**
   * Called after the change, once per change. Keep it cheap and idempotent (e.g. Next.js
   * `router.refresh()`); it never receives record values.
   */
  readonly onChange: ServerStateListener;
  readonly children?: ReactNode;
}

/**
 * Tells the host when something on the server changed. Wrap the part of the app that renders
 * Eachform panels, pages and Studio, from a client component:
 *
 * ```tsx
 * 'use client';
 * export function Refresh({ children }: { children: ReactNode }) {
 *   const router = useRouter(); // next/navigation
 *   return <ServerStateProvider onChange={() => router.refresh()}>{children}</ServerStateProvider>;
 * }
 * ```
 *
 * A nested provider replaces the outer one for its subtree (Studio's previews use one that does
 * nothing: nothing in a preview is saved).
 */
export function ServerStateProvider({ onChange, children }: ServerStateProviderProps): ReactNode {
  return <ServerStateContext value={onChange}>{children}</ServerStateContext>;
}

const NOTHING: ServerStateListener = () => {};

/** The host's listener for server state changes, or one that does nothing without a provider. */
export function useServerStateChange(): ServerStateListener {
  return use(ServerStateContext) ?? NOTHING;
}
