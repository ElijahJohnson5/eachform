'use client';

import type { PageTrail } from '@eachform/protocol';
import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import { createBrowserClient } from './client.ts';
import type { EachformBrowserClient } from './client.ts';
import type { HostComponents } from './components.tsx';
import { useDraftOverride } from './draft-override.ts';
import type { DraftOverride } from './draft-override.ts';
import { DraftPage } from './draft-page.tsx';
import { Boundary } from './feature-slot.tsx';
import { PanelRuntimeContext } from './forms.tsx';
import type { PanelRuntime } from './forms.tsx';
import { PageNotice } from './page-notice.tsx';
import { pagePlace } from './page-place.ts';
import { PageParents } from './page-routes.tsx';
import type { JsonObject, UiNode, ValidPanel } from './protocol.ts';
import { EachformProvider, useEachformConfig } from './provider.tsx';
import type { EachformConfig, EachformErrorEvent, PanelErrorDisplay } from './provider.tsx';
import { renderTree } from './render.tsx';
import type { ValueFormatter } from './render.tsx';
import { ServerStateProvider, useServerStateChange } from './server-state.tsx';
import { diagnosticIdOf, validatePanel } from './validate.ts';
import type { ValidationResult } from './validate.ts';
import type { EntityHref } from './value-format.ts';

/** A preview's or draft's writes are never saved: nothing to tell the host. */
const NO_CHANGE = (): void => {};

/** A page as the host's server resolved it (`resolvePage`), passed down as a plain prop. */
export interface EachformPageData {
  readonly slug: string;
  readonly title: string;
  /** The pages above it (ADR-0039), for {@link EachformBreadcrumbs}. */
  readonly trail?: PageTrail;
  /** The parent of each page of its feature that has one, for the paths of its links. */
  readonly parents?: Readonly<Record<string, string | undefined>>;
  /** The `page-response` panel; validated here before anything renders. */
  readonly panel: unknown;
}

export interface EachformPageProps {
  readonly page: EachformPageData;
  /** The route context the page was resolved with (for `slot.*` bindings in the tree). */
  readonly pageContext?: JsonObject;
  /**
   * The page surface the page was resolved on (e.g. `custom.page`). Required for pages with
   * forms: a form submit names the surface, slug and page, and the server re-resolves the page.
   * Without it, forms report that they cannot submit.
   */
  readonly surface?: string;
  /** Same-origin path of the page submit route. Default `/api/eachform/page-submit`. */
  readonly submitEndpoint?: string;
  /** Same-origin path of the page route, used to reload the page. Default `/api/eachform/pages`. */
  readonly pageEndpoint?: string;
  /** Host adapters, from a `'use client'` module when rendered by a server component. */
  readonly components?: Partial<HostComponents>;
  /**
   * A browser client to use instead of the page routes (e.g. `createPreviewPageClient`, which
   * answers from synthetic data). `submitEndpoint` and `pageEndpoint` are then ignored.
   */
  readonly client?: EachformBrowserClient;
  readonly formatValue?: ValueFormatter;
  /**
   * The host's URL for an entity a reference field names (ADR-0035), e.g. `/jobs/<id>`; from a
   * `'use client'` module when rendered by a server component.
   */
  readonly entityHref?: EntityHref;
  /** Called for an invalid or failing page (default: `console.warn`). */
  readonly onError?: (event: EachformErrorEvent) => void;
  /** Default `'fallback'`. */
  readonly panelErrors?: PanelErrorDisplay;
}

/** Why a page tree is refused: a node or form a page may not have in protocol v1. */
function refusedNode(node: UiNode): string | undefined {
  switch (node.type) {
    case 'button':
      return 'page trees cannot have buttons';
    case 'form':
      if (node.submit.thenAction !== undefined) return 'page forms cannot trigger host actions';
      return firstRefused(node.children);
    case 'stack':
      return firstRefused(node.children);
    case 'when':
      return firstRefused(node.else === undefined ? [node.then] : [node.then, node.else]);
    case 'list':
      return refusedNode(node.item);
    default:
      return undefined;
  }
}

function firstRefused(nodes: readonly UiNode[]): string | undefined {
  for (const child of nodes) {
    const reason = refusedNode(child);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

/** `validatePanel` plus the page rules: no buttons, no forms that trigger host actions. */
function validatePagePanel(value: unknown): ValidationResult<ValidPanel> {
  const validated = validatePanel(value);
  if (!validated.ok) return validated;
  const reason = refusedNode(validated.value.tree.root);
  return reason === undefined
    ? validated
    : { ok: false, code: 'bad_scope', path: '/tree/root', message: reason };
}

/**
 * Renders one feature page the host's server resolved, with exactly the slot renderer: the panel
 * is validated (`validatePanel`) and drawn through the host's components inside its `Panel`
 * wrapper. Pages may hold record forms (`saveRecord`, `createRecord`) and links to the feature's
 * other pages (host `Link` component); a page tree with buttons or forms that trigger host
 * actions is refused. Forms submit to the page submit route, and the refreshed panel replaces
 * the page's. An invalid or failing page shows the host's `PanelFallback` (or nothing) and is
 * reported to `onError`; it never breaks the host layout. The title is the host's to render, so
 * it is not drawn here.
 */
export function EachformPage({
  page,
  pageContext,
  surface,
  submitEndpoint,
  pageEndpoint,
  components,
  client: givenClient,
  formatValue,
  entityHref,
  onError,
  panelErrors,
}: EachformPageProps): ReactNode {
  // Preview in place: while Studio has a draft of this page open in this tab, the draft shows
  // instead (from Studio's preview client, under a ribbon). Never on the server, never when the
  // page brings its own client (Studio's own preview canvas).
  const override = useDraftOverride(givenClient === undefined ? page.slug : undefined);
  // One client per endpoint pair (createBrowserClient checks they are same-origin paths).
  const client = useMemo(
    () =>
      givenClient ??
      createBrowserClient({
        ...(submitEndpoint === undefined ? {} : { pageSubmitEndpoint: submitEndpoint }),
        ...(pageEndpoint === undefined ? {} : { pageEndpoint }),
      }),
    [givenClient, submitEndpoint, pageEndpoint],
  );
  if (override !== null) {
    return (
      <EachformDraftPage
        override={override}
        slug={page.slug}
        title={page.title}
        pageContext={pageContext ?? {}}
        {...(surface === undefined ? {} : { surface })}
        {...(components === undefined ? {} : { components })}
        {...(formatValue === undefined ? {} : { formatValue })}
        {...(entityHref === undefined ? {} : { entityHref })}
        {...(onError === undefined ? {} : { onError })}
        {...(panelErrors === undefined ? {} : { panelErrors })}
      />
    );
  }
  return (
    <EachformProvider
      client={client}
      {...(components === undefined ? {} : { components })}
      {...(formatValue === undefined ? {} : { formatValue })}
      {...(entityHref === undefined ? {} : { entityHref })}
      {...(onError === undefined ? {} : { onError })}
      {...(panelErrors === undefined ? {} : { panelErrors })}
    >
      <PageBody page={page} pageContext={pageContext ?? {}} surface={surface} client={client} />
    </EachformProvider>
  );
}

const NO_CONTEXT: JsonObject = {};

export interface EachformDraftPageProps {
  /** The draft to show (Studio builds it; see `draftOverride`). */
  readonly override: DraftOverride;
  readonly slug: string;
  readonly title?: string;
  readonly pageContext?: JsonObject;
  /** Default `custom.page`. */
  readonly surface?: string;
  readonly components?: Partial<HostComponents>;
  readonly formatValue?: ValueFormatter;
  readonly entityHref?: EntityHref;
  readonly onError?: (event: EachformErrorEvent) => void;
  readonly panelErrors?: PanelErrorDisplay;
}

/**
 * A page of a draft, under a "Previewing draft" ribbon: loaded and submitted through the
 * override's preview client (live reads, an in-memory overlay, dry-run actions), rendered with
 * exactly the page renderer. `EachformPage` shows it while an override covers its slug; a host
 * route for a page that is not published yet renders it directly.
 */
export function EachformDraftPage({
  override,
  slug,
  title = '',
  pageContext = NO_CONTEXT,
  surface = 'custom.page',
  components,
  formatValue,
  entityHref,
  onError,
  panelErrors,
}: EachformDraftPageProps): ReactNode {
  const place = pagePlace(override.pages ?? [], slug);
  // Nothing a draft does is saved: the host is never told the server changed.
  return (
    <ServerStateProvider onChange={NO_CHANGE}>
      <EachformProvider
        client={override.client}
        {...(components === undefined ? {} : { components })}
        {...(formatValue === undefined ? {} : { formatValue })}
        {...(entityHref === undefined ? {} : { entityHref })}
        {...(onError === undefined ? {} : { onError })}
        {...(panelErrors === undefined ? {} : { panelErrors })}
      >
        <DraftPage
          override={override}
          slug={slug}
          surface={surface}
          pageContext={pageContext}
          {...(onError === undefined ? {} : { onError })}
          render={(panel) => (
            <PageBody
              page={{ slug, title, panel, ...place }}
              pageContext={pageContext}
              surface={surface}
              client={override.client}
            />
          )}
        />
      </EachformProvider>
    </ServerStateProvider>
  );
}

/** A panel shown in place of the server-rendered one (after a submit or a reload). */
interface Replacement {
  /** The `page.panel` it replaces; a new server-rendered panel drops the replacement. */
  readonly source: unknown;
  /** The new panel, or `null` when the page no longer renders for this user. */
  readonly panel: ValidPanel | null;
}

function PageBody({
  page,
  pageContext,
  surface,
  client,
}: {
  readonly page: EachformPageData;
  readonly pageContext: JsonObject;
  readonly surface: string | undefined;
  readonly client: EachformBrowserClient;
}): ReactNode {
  const config = useEachformConfig();
  const where = `page:${page.slug}`;
  const result = useMemo(() => validatePagePanel(page.panel), [page.panel]);
  const [replacement, setReplacement] = useState<Replacement | null>(null);
  const reloading = useRef<AbortController | null>(null);
  const report = useEffectEvent((event: EachformErrorEvent) => config?.onError(event));
  useEffect(() => {
    if (result.ok) return;
    report({
      kind: 'invalid_panel',
      slot: where,
      message: `${result.code} at ${result.path}: ${result.message}`,
    });
  }, [result, where]);
  useEffect(() => () => reloading.current?.abort(), []);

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
  const source = page.panel;
  const current = replacement !== null && replacement.source === source ? replacement : null;
  // The page no longer renders for this user (e.g. access was withdrawn): show nothing.
  if (current !== null && current.panel === null) return null;
  const panel = current?.panel ?? result.value;

  // A panel from the submit or page route passed `validatePanel`; it must also be a page panel.
  const replace = (next: ValidPanel | null, why: string): void => {
    const reason = next === null ? undefined : refusedNode(next.tree.root);
    if (next !== null && reason !== undefined) {
      config.onError({
        kind: 'invalid_panel',
        slot: where,
        message: `${why}: ${reason}`,
        feature: next.feature,
        panelId: next.panelId,
        diagnosticId: next.diagnosticId,
      });
      return;
    }
    setReplacement({ source, panel: next });
  };
  const reload = (): void => {
    reloading.current?.abort();
    if (surface === undefined || client.fetchPage === undefined) return;
    const fetchPage = client.fetchPage.bind(client);
    const controller = new AbortController();
    reloading.current = controller;
    const run = async (): Promise<void> => {
      let next: ValidPanel | null;
      try {
        next = await fetchPage(
          { surface, slug: page.slug, pageContext },
          { signal: controller.signal },
        );
      } catch (error) {
        if (controller.signal.aborted) return;
        config.onError({
          kind: 'request_failed',
          slot: where,
          message: 'the page could not be reloaded',
          error,
        });
        return;
      }
      if (!controller.signal.aborted) replace(next, 'the reloaded page is refused');
    };
    void run();
  };

  return (
    <PageParents parents={page.parents}>
      <PageNotice slug={page.slug} components={config.components} />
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
          <PageTree
            panel={panel}
            slug={page.slug}
            where={where}
            surface={surface}
            pageContext={pageContext}
            config={config}
            replacePanel={(next) => replace(next, 'the refreshed page is refused')}
            reload={reload}
          />
        </Wrapper>
      </Boundary>
    </PageParents>
  );
}

function PageTree({
  panel,
  slug,
  where,
  surface,
  pageContext,
  config,
  replacePanel,
  reload,
}: {
  readonly panel: ValidPanel;
  readonly slug: string;
  readonly where: string;
  readonly surface: string | undefined;
  readonly pageContext: JsonObject;
  readonly config: EachformConfig;
  readonly replacePanel: (panel: ValidPanel) => void;
  readonly reload: () => void;
}): ReactNode {
  const changed = useServerStateChange();
  const scope = { data: panel.data, slot: pageContext, ...(panel.now ? { now: panel.now } : {}) };
  const tree = renderTree(panel.tree, scope, config);
  // Without the surface a form cannot name its page: forms then say they cannot submit.
  if (surface === undefined) return tree;
  const runtime: PanelRuntime = {
    client: config.client,
    slot: where,
    slotContext: pageContext,
    page: { surface, slug },
    panel,
    replacePanel,
    reload,
    changed: () => changed({ kind: 'write', feature: panel.feature }),
    onError: config.onError,
  };
  return <PanelRuntimeContext value={runtime}>{tree}</PanelRuntimeContext>;
}
