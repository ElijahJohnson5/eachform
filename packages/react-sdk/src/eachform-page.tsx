'use client';

import { useEffect, useEffectEvent, useMemo } from 'react';
import type { ReactNode } from 'react';

import type { HostComponents } from './components.tsx';
import { Boundary } from './feature-slot.tsx';
import type { JsonObject, UiNode } from './protocol.ts';
import { EachformProvider, useEachformConfig } from './provider.tsx';
import type { EachformErrorEvent, PanelErrorDisplay } from './provider.tsx';
import { renderTree } from './render.tsx';
import type { ValueFormatter } from './render.tsx';
import { diagnosticIdOf, validatePanel } from './validate.ts';

/** A page as the host's server resolved it (`resolvePage`), passed down as a plain prop. */
export interface EachformPageData {
  readonly slug: string;
  readonly title: string;
  /** The `page-response` panel; validated here before anything renders. */
  readonly panel: unknown;
}

export interface EachformPageProps {
  readonly page: EachformPageData;
  /** The route context the page was resolved with (for `slot.*` bindings in the tree). */
  readonly pageContext?: JsonObject;
  /** Host adapters, from a `'use client'` module when rendered by a server component. */
  readonly components?: Partial<HostComponents>;
  readonly formatValue?: ValueFormatter;
  /** Called for an invalid or failing page (default: `console.warn`). */
  readonly onError?: (event: EachformErrorEvent) => void;
  /** Default `'fallback'`. */
  readonly panelErrors?: PanelErrorDisplay;
}

/** Node types a page tree may not use in v1 (no page submit path). */
const INTERACTIVE: ReadonlySet<string> = new Set(['form', 'checkbox', 'input', 'select', 'button']);

function interactive(node: UiNode): boolean {
  if (INTERACTIVE.has(node.type)) return true;
  switch (node.type) {
    case 'stack':
      return node.children.some(interactive);
    case 'when':
      return interactive(node.then) || (node.else !== undefined && interactive(node.else));
    case 'list':
      return interactive(node.item);
    default:
      return false;
  }
}

/**
 * Renders one feature page the host's server resolved, with exactly the slot renderer: the panel
 * is validated (`validatePanel`) and drawn through the host's components inside its `Panel`
 * wrapper. A page tree with forms or buttons is refused (pages are read-only in v1). An invalid
 * or failing page shows the host's `PanelFallback` (or nothing) and is reported to `onError`; it
 * never breaks the host layout. The title is the host's to render, so it is not drawn here.
 */
export function EachformPage({
  page,
  pageContext,
  components,
  formatValue,
  onError,
  panelErrors,
}: EachformPageProps): ReactNode {
  return (
    <EachformProvider
      {...(components === undefined ? {} : { components })}
      {...(formatValue === undefined ? {} : { formatValue })}
      {...(onError === undefined ? {} : { onError })}
      {...(panelErrors === undefined ? {} : { panelErrors })}
    >
      <PageBody page={page} pageContext={pageContext ?? {}} />
    </EachformProvider>
  );
}

function PageBody({
  page,
  pageContext,
}: {
  readonly page: EachformPageData;
  readonly pageContext: JsonObject;
}): ReactNode {
  const config = useEachformConfig();
  const where = `page:${page.slug}`;
  const result = useMemo(() => {
    const validated = validatePanel(page.panel);
    if (validated.ok && interactive(validated.value.tree.root)) {
      return {
        ok: false as const,
        code: 'interactive_page',
        path: '/tree/root',
        message: 'page trees cannot have forms or buttons',
      };
    }
    return validated;
  }, [page.panel]);
  const report = useEffectEvent((event: EachformErrorEvent) => config?.onError(event));
  useEffect(() => {
    if (result.ok) return;
    report({
      kind: 'invalid_panel',
      slot: where,
      message: `${result.code} at ${result.path}: ${result.message}`,
    });
  }, [result, where]);

  if (!config) return null;
  const { Panel: Wrapper, PanelFallback } = config.components;
  const diagnosticId = diagnosticIdOf(page.panel);
  const fallback =
    config.panelErrors === 'hide' ? null : (
      <Wrapper>
        {diagnosticId === undefined ? (
          <PanelFallback />
        ) : (
          <PanelFallback diagnosticId={diagnosticId} />
        )}
      </Wrapper>
    );
  if (!result.ok) return fallback;
  const panel = result.value;
  return (
    <Boundary
      resetKey={panel}
      fallback={fallback}
      onError={(error) => {
        config.onError({
          kind: 'render_failed',
          slot: where,
          message: error instanceof Error ? error.message : 'page failed to render',
          feature: panel.feature,
          panelId: panel.panelId,
          diagnosticId: panel.diagnosticId,
          error,
        });
      }}
    >
      <Wrapper feature={panel.feature} panelId={panel.panelId}>
        {renderTree(panel.tree, { data: panel.data, slot: pageContext }, config)}
      </Wrapper>
    </Boundary>
  );
}
