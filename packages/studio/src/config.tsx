'use client';

// What the host tells Studio about itself: its product name, its role names, the component map
// feature previews render through (the same one its own pages use, so a preview looks the way the
// published change will), and whether to show technical details (provider staff only).

import type { HostComponents } from '@eachform/react';
import { createContext, use } from 'react';
import type { Context } from 'react';

import type { ReviewWords } from './review-text.ts';

export interface StudioConfig extends ReviewWords {
  /** The host's components for feature content; Studio replaces only `Link` in previews. */
  readonly components: Partial<HostComponents>;
  /** Digests, generations, bindings and lineage under "Technical details". */
  readonly showTechnicalDetails: boolean;
  /** Where the host's feature pages live (`/custom/{path}`), for "Open on its page". */
  readonly draftPagePath?: string;
}

const DEFAULT_CONFIG: StudioConfig = {
  provider: 'your provider',
  components: {},
  showTechnicalDetails: false,
};

export const StudioConfigContext: Context<StudioConfig> =
  createContext<StudioConfig>(DEFAULT_CONFIG);

export function useStudioConfig(): StudioConfig {
  return use(StudioConfigContext);
}
