/**
 * `@eachform/studio`: Studio for a SaaS customer's administrator, mounted by the host app as a
 * page (`EachformStudio`) or a drawer (`EachformStudioDrawer` + `StudioLauncher` / `useStudio`).
 * Browser only; it talks to the host's same-origin Studio relay (`@eachform/server/studio`), never
 * to the control plane. Styles: `@eachform/studio/styles.css`.
 */

export { EachformStudio } from './studio.tsx';
export type { EachformStudioProps, StudioOptions } from './studio.tsx';
export { EachformStudioDrawer, StudioLauncher } from './drawer.tsx';
export type { EachformStudioDrawerProps, StudioLauncherProps } from './drawer.tsx';
export { StudioDraftPage } from './draft-page.tsx';
export { DRAFT_PREVIEW_PARAM } from './draft-param.ts';
export type { StudioDraftPageProps } from './draft-page.tsx';
export { useStudio } from './store.ts';
export type { StudioControls, StudioEntry } from './store.ts';
export { draftStatus, featureStatus, publicationStatus } from './status.ts';
export type { StatusKind, StatusTone, StatusWords, StudioStatus } from './status.ts';
