// What the host relay returns for a Studio authoring conversation (ADR-0023), narrowed for
// rendering. The relay built it from the control plane's tenant-scoped record and re-checked the
// stored draft; this only checks the members the page reads.

import type { PreviewPageSpec } from '@eachform/react/preview';

import type { ConversationBase } from '../../../src/ui/studio-base-text.ts';
import type { Review, ReviewChange } from '../../../src/ui/studio-review-text.ts';
import type { PreviewFixtureData } from './studio-preview-canvas.tsx';
import { isRecord } from './studio-request.ts';

export interface AuthoringTurn {
  readonly seq: number;
  readonly from: 'admin' | 'studio';
  readonly kind: string;
  readonly text: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly details: readonly string[];
}

export interface AuthoringPreview {
  readonly feature: string;
  readonly pages: readonly (PreviewPageSpec & {
    readonly navigation: { readonly label: string } | null;
  })[];
  readonly fixtures: PreviewFixtureData | null;
}

/** Where a publication request stands (the control plane's Studio state, ADR-0020). */
export interface PublicationState {
  readonly id: string;
  readonly kind: 'publish' | 'rollback';
  readonly state: string;
  readonly version: string;
  readonly artifactDigest: string;
  readonly reason: string | null;
  readonly nextStep: string | null;
}

/** A build of a saved draft for review (ADR-0024). */
export interface DraftBuild {
  readonly id: string;
  readonly draftVersion: number;
  readonly state: 'building' | 'ready' | 'failed';
  readonly artifactDigest: string | null;
  readonly offer: string | null;
  readonly code: string | null;
  readonly reason: string | null;
  readonly publication: PublicationState | null;
}

export interface AuthoringView {
  readonly conversation: {
    readonly id: string;
    readonly feature: string;
    readonly version: number;
    readonly state: 'open' | 'clarifying' | 'previewing';
    /** The installed revision it refines (ADR-0025): a provider revision or a Studio draft's. */
    readonly base: ConversationBase & { readonly artifactDigest: string };
    readonly current: boolean;
    readonly turnsLeft: number;
  };
  readonly notice: string | null;
  readonly turns: readonly AuthoringTurn[];
  readonly installed: { readonly version: string; readonly preview: AuthoringPreview } | null;
  readonly draft: {
    readonly version: number;
    readonly planDigest: string;
    readonly preview: AuthoringPreview;
    readonly review: Review & {
      readonly uses: { readonly resources: readonly string[]; readonly actions: readonly string[] };
    };
    readonly changes: readonly ReviewChange[];
    readonly warnings: readonly string[];
  } | null;
  /** Builds of this conversation's drafts, newest first. */
  readonly candidates?: readonly DraftBuild[];
}

export function readAuthoringView(value: unknown): AuthoringView | undefined {
  if (!isRecord(value) || !isRecord(value['conversation']) || !Array.isArray(value['turns'])) {
    return undefined;
  }
  const { id, version } = value['conversation'];
  if (typeof id !== 'string' || typeof version !== 'number') return undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the relay checked the rest
  return value as unknown as AuthoringView;
}

/** Plain-language name of a feature slug (`equipment-management` → `Equipment management`). */
export function featureTitle(slug: string): string {
  const words = slug.replaceAll('-', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
