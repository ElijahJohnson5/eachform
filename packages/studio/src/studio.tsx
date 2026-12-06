'use client';

// Page mode: Studio as a whole page of the host app (a settings page, say). The host's layout
// stays around it; Studio routes inside itself and never touches the host's router.

import type { HostComponents } from '@eachform/react';
import { useId, useMemo } from 'react';
import type { ReactNode } from 'react';

import { StudioApp } from './app.tsx';
import { StudioConfigContext } from './config.tsx';
import type { StudioConfig } from './config.tsx';

/** What both placements take. */
export interface StudioOptions {
  /** The host's Studio relay (`@eachform/server/studio`); same origin. */
  readonly endpoint?: string;
  /**
   * The relay binding for this tenant and actor, if the host renders it into the page
   * (`studioInstanceFor`). Without it Studio takes the one the relay answers with.
   */
  readonly instance?: string;
  /** The host's product name, as its customers know it ("FieldOps"). */
  readonly provider: string;
  /** How the host names its roles in sentences, e.g. `{ admin: 'administrators' }`. */
  readonly roles?: Readonly<Record<string, string>>;
  /** The host's components, so previews look like the host app. */
  readonly components?: Partial<HostComponents>;
  /** Digests, generations and bindings under "Technical details" (provider staff only). */
  readonly showTechnicalDetails?: boolean;
  /** `system` (default) follows the device; `light` or `dark` pins one. */
  readonly theme?: 'system' | 'light' | 'dark';
  /** Studio's heading. Default: "Customize <provider>". */
  readonly title?: string;
  /**
   * Fallback for a relay that predates authoring in its `capabilities` answer: the features the
   * host lets Studio draft changes to.
   */
  readonly authoringFeatures?: readonly string[];
  /**
   * Where the host's feature pages live, with `{path}` for the page's path (its parents' slugs,
   * then its own, ADR-0039) or `{slug}` for its slug alone (e.g. `/custom/{path}`): Studio
   * then offers to open a draft's page there (`?eachform-preview=<conversation>`, rendered by the
   * host with `StudioDraftPage` for the admin drafting it). Without it, no such link.
   */
  readonly draftPagePath?: string;
}

export interface EachformStudioProps extends StudioOptions {
  readonly mode?: 'page';
}

export const DEFAULT_ENDPOINT = '/api/eachform/studio';

/** The theme attribute and the configuration both placements set up. */
export function useStudioFrame(options: StudioOptions): {
  readonly config: StudioConfig;
  readonly theme: string | undefined;
  readonly title: string;
} {
  const {
    provider,
    roles,
    components,
    showTechnicalDetails = false,
    theme = 'system',
    draftPagePath,
  } = options;
  const config = useMemo<StudioConfig>(
    () => ({
      provider,
      ...(roles === undefined ? {} : { roles }),
      components: components ?? {},
      showTechnicalDetails,
      ...(draftPagePath === undefined ? {} : { draftPagePath }),
    }),
    [provider, roles, components, showTechnicalDetails, draftPagePath],
  );
  return {
    config,
    theme: theme === 'system' ? undefined : theme,
    title: options.title ?? `Customize ${provider}`,
  };
}

/** Studio as a page of the host app. */
export function EachformStudio(props: EachformStudioProps): ReactNode {
  const titleId = useId();
  const { config, theme, title } = useStudioFrame(props);
  return (
    <StudioConfigContext value={config}>
      <section
        className="ef-root ef-root--page"
        data-theme={theme}
        aria-labelledby={titleId}
        data-testid="eachform-studio"
      >
        <StudioApp
          endpoint={props.endpoint ?? DEFAULT_ENDPOINT}
          instance={props.instance}
          authoring={props.authoringFeatures}
          placement="page"
          title={title}
          titleId={titleId}
        />
      </section>
    </StudioConfigContext>
  );
}
