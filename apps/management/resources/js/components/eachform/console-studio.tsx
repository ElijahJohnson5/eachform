import '@eachform/studio/styles.css';
import '@/components/eachform/console-studio.css';
import type { JsonObject } from '@eachform/react';
import {
  EachformStudio,
  EachformStudioDrawer,
  StudioDraftPage,
  StudioLauncher,
} from '@eachform/studio';
import { usePage } from '@inertiajs/react';
import { cn } from 'cn';
import { useEffect, useState } from 'react';

import { consoleComponents } from '@/components/eachform/console-components.tsx';
import type { ConsoleStudio, SharedProps } from '@/types/index.ts';

/** The product's name as Studio says it ("Customize Eachform"). */
const PROVIDER = 'Eachform';

/** Console roles as Studio's sentences read them ("Ask … to publish"). */
const ROLES: Readonly<Record<string, string>> = {
  owner: 'owners',
  engineer: 'engineers',
  publisher: 'publishers',
  viewer: 'viewers',
  admin: 'owners and engineers',
};

/** Studio for this organization and member, while it is on (D8: `null` for viewers). */
export function useConsoleStudio(): ConsoleStudio | null {
  return usePage<SharedProps>().props.eachform?.studio ?? null;
}

/** Where a draft's page opens: the Console's own feature-page route. */
function useDraftPagePath(): string | undefined {
  const base = usePage<SharedProps>().props.eachform?.pageBase;
  return base === undefined ? undefined : `${base}/{path}`;
}

type ConsoleTheme = 'system' | 'light' | 'dark';

function documentTheme(): ConsoleTheme {
  if (typeof document === 'undefined') return 'system';
  const root = document.documentElement.classList;
  if (root.contains('dark')) return 'dark';
  return root.contains('light') ? 'light' : 'system';
}

/** Studio follows the Console's own theme switch (a class on `<html>`), not only the system's. */
export function useConsoleTheme(): ConsoleTheme {
  const [theme, setTheme] = useState<ConsoleTheme>(documentTheme);
  useEffect(() => {
    const observer = new MutationObserver(() => setTheme(documentTheme()));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

/**
 * Studio's drawer, once per page, for owners and engineers (they draft). While it is open on a
 * draft, the Console's own slots and feature pages show the draft in place (`draftOverride`),
 * drawn with the Console's components. Nothing for anyone else.
 */
export function ConsoleStudioDrawer() {
  const studio = useConsoleStudio();
  const theme = useConsoleTheme();
  const draftPagePath = useDraftPagePath();
  if (studio === null || !studio.canAuthor) return null;
  return (
    <div className="console-studio">
      <EachformStudioDrawer
        provider={PROVIDER}
        endpoint={studio.endpoint}
        instance={studio.instance}
        roles={ROLES}
        components={consoleComponents}
        theme={theme}
        {...(draftPagePath === undefined ? {} : { draftPagePath })}
      />
    </div>
  );
}

/** Studio as a page, under the organization's settings (publishers publish from here). */
export function ConsoleStudioPage({ studio }: { studio: ConsoleStudio }) {
  const theme = useConsoleTheme();
  const draftPagePath = useDraftPagePath();
  return (
    <div className="console-studio">
      <EachformStudio
        mode="page"
        provider={PROVIDER}
        endpoint={studio.endpoint}
        instance={studio.instance}
        roles={ROLES}
        components={consoleComponents}
        theme={theme}
        {...(draftPagePath === undefined ? {} : { draftPagePath })}
      />
    </div>
  );
}

/** A Studio draft's page at the Console's feature-page route, for the author drafting it. */
export function ConsoleDraftPage({
  studio,
  conversation,
  slug,
  pageContext,
}: {
  studio: ConsoleStudio;
  conversation: string;
  slug: string;
  pageContext: JsonObject;
}) {
  return (
    <div className="console-studio">
      <StudioDraftPage
        conversation={conversation}
        slug={slug}
        pageContext={pageContext}
        components={consoleComponents}
        endpoint={studio.endpoint}
        instance={studio.instance}
        titleClassName="text-[1.65rem] leading-tight font-bold tracking-[-0.02em] text-balance"
      />
    </div>
  );
}

/**
 * The header's **Customize**: opens the drawer. The glyph is the Console's mark drawn unfinished,
 * a block with its corner piece still dashed in: a change that is not set yet. Renders nothing
 * where no drawer is mounted (viewers, publishers, Studio off).
 */
export function CustomizeLauncher({ className }: { className?: string }) {
  return (
    <StudioLauncher
      className={cn(
        'group inline-flex shrink-0 items-center gap-2 rounded-md border border-rule bg-surface px-2 py-1 text-sm font-semibold text-ink',
        'hover:border-rule-strong hover:bg-sunken aria-expanded:border-ink',
        'focus-visible:ring-3 focus-visible:ring-seal/35 focus-visible:outline-none sm:px-2.5',
        className,
      )}
    >
      <UnfinishedMark className="size-4.5" />
      <span className="max-sm:sr-only">Customize</span>
    </StudioLauncher>
  );
}

/** The Console's mark, unfinished: Customize's glyph, in the header and under Settings. */
export function UnfinishedMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={cn('shrink-0', className)}>
      <rect
        x="3"
        y="3"
        width="18"
        height="18"
        rx="4"
        className="fill-none stroke-current"
        strokeWidth="2"
      />
      <rect
        x="12.5"
        y="12.5"
        width="5"
        height="5"
        rx="1"
        className="fill-none stroke-graphite group-hover:stroke-ink"
        strokeWidth="1.6"
        strokeDasharray="2 1.6"
      />
    </svg>
  );
}
