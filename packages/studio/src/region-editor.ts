// Extension point for "Rearrange this page" (E6-p, regions). Home offers the action only when a
// page has a region (`StudioEntry.region`) and a region editor is set here; the `rearrange` route
// renders it. Until the region editor lands this stays `null` and the action is hidden, so no one
// is offered something that does nothing.
//
// To wire it: set `REGION_EDITOR` to the region editor component. It gets the region, the page's
// context (a hint, as everywhere in Studio) and `onDone`, which goes back to the page's Home.

import type { ComponentType } from 'react';

import type { StudioEntry } from './store.ts';

export interface RegionEditorProps {
  /** The region to rearrange, e.g. `job.details.main`. */
  readonly region: string;
  /** The page's context (`{ jobId }`), for previews; never trusted by the relay. */
  readonly context: StudioEntry['context'];
  /** Back to the page's Home. */
  readonly onDone: () => void;
}

/** The region editor, once there is one (`null`: "Rearrange this page" is not offered). */
export const REGION_EDITOR: ComponentType<RegionEditorProps> | null = null;
