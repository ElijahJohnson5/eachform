/**
 * `@eachform/studio`: Studio for a SaaS customer's administrator, mounted by the host app. Browser
 * only; it talks to the host's same-origin Studio relay (`@eachform/server/studio`), never to the
 * control plane.
 */

export { StudioWorkspace } from './studio-workspace.tsx';
export type { StudioWorkspaceProps } from './studio-workspace.tsx';
