import { Form, Head, Link, router, usePage } from '@inertiajs/react';
import { cn } from 'cn';
import {
  BoxesIcon,
  ChevronRightIcon,
  FileClockIcon,
  KeyRoundIcon,
  LayoutGridIcon,
  LogOutIcon,
  UsersIcon,
  XIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import { routes } from '@/lib/routes.ts';
import type { AppRef, EnvironmentRef, OrgContext, SharedProps } from '@/types/index.ts';

export interface Crumb {
  readonly label: string;
  readonly href?: string;
}

export interface AppLayoutProps {
  readonly org: OrgContext;
  readonly app?: AppRef;
  readonly environment?: Pick<EnvironmentRef, 'name'>;
  /** Crumbs after the organization, application and environment ones. */
  readonly crumbs?: readonly Crumb[];
  readonly title: string;
  readonly children: ReactNode;
}

const NO_CRUMBS: readonly Crumb[] = [];

/** Shell of every organization page: switcher, navigation, breadcrumbs and flash toasts. */
export function AppLayout({
  org,
  app,
  environment,
  crumbs = NO_CRUMBS,
  title,
  children,
}: AppLayoutProps) {
  const page = usePage<SharedProps>();
  const { auth, organizations, status } = page.props;
  const path = page.url.split('?')[0] ?? page.url;
  const toast = useToast(page.flash, status);

  const trail: Crumb[] = [{ label: org.name, href: routes.org(org.slug) }];
  if (app !== undefined) trail.push({ label: app.name, href: routes.app(org.slug, app.slug) });
  if (app !== undefined && environment !== undefined) {
    trail.push({
      label: environment.name,
      href: routes.environment(org.slug, app.slug, environment.name),
    });
  }
  trail.push(...crumbs);

  const orgNav = [
    { label: 'Applications', href: routes.org(org.slug), icon: LayoutGridIcon, exact: true },
    { label: 'Members', href: routes.members(org.slug), icon: UsersIcon },
    { label: 'CLI tokens', href: routes.tokens(org.slug), icon: KeyRoundIcon },
    { label: 'Audit log', href: routes.audit(org.slug), icon: FileClockIcon },
  ];
  const environmentNav =
    app !== undefined && environment !== undefined
      ? [
          {
            label: 'Status',
            href: routes.environment(org.slug, app.slug, environment.name),
            exact: true,
          },
          { label: 'Contracts', href: routes.contracts(org.slug, app.slug, environment.name) },
          {
            label: 'Installations',
            href: routes.installations(org.slug, app.slug, environment.name),
          },
          {
            label: 'Runtime credentials',
            href: routes.runtimeCredentials(org.slug, app.slug, environment.name),
          },
          { label: 'Integration guide', href: routes.guide(org.slug, app.slug, environment.name) },
        ]
      : [];
  const active = (href: string, exact = false) =>
    exact ? path === href : path === href || path.startsWith(`${href}/`);

  return (
    <div className="flex min-h-screen bg-muted/40">
      <Head title={`${title} · ${org.name}`} />
      <a
        href="#main"
        className="sr-only z-50 rounded bg-background px-3 py-2 focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        Skip to content
      </a>
      <aside className="hidden w-60 shrink-0 flex-col gap-4 border-r bg-sidebar p-3 md:flex">
        <div className="grid gap-1">
          <label htmlFor="org-switcher" className="px-1 text-xs font-medium text-muted-foreground">
            Organization
          </label>
          <select
            id="org-switcher"
            className="h-8 rounded-lg border bg-background px-2 text-sm"
            value={org.slug}
            onChange={(event) => router.visit(routes.org(event.target.value))}
          >
            {organizations.map((candidate) => (
              <option key={candidate.slug} value={candidate.slug}>
                {candidate.name} ({candidate.role})
              </option>
            ))}
          </select>
        </div>
        <nav aria-label="Organization" className="grid gap-0.5">
          {orgNav.map(({ label, href, icon: Icon, exact }) => (
            <Link
              key={href}
              href={href}
              aria-current={active(href, exact) ? 'page' : undefined}
              className={cn(
                'flex items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-sidebar-accent focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
                active(href, exact) && 'bg-sidebar-accent font-medium',
              )}
            >
              <Icon className="size-4" aria-hidden />
              {label}
            </Link>
          ))}
        </nav>
        {app !== undefined && (
          <nav aria-label="Application" className="grid gap-0.5">
            <p className="px-2 text-xs font-medium text-muted-foreground">
              <BoxesIcon className="mr-1 inline size-3" aria-hidden />
              {app.name}
            </p>
            <Link
              href={routes.app(org.slug, app.slug)}
              aria-current={active(routes.app(org.slug, app.slug), true) ? 'page' : undefined}
              className={cn(
                'rounded-md px-2 py-1.5 text-sm hover:bg-sidebar-accent',
                active(routes.app(org.slug, app.slug), true) && 'bg-sidebar-accent font-medium',
              )}
            >
              Environments &amp; features
            </Link>
            {environment !== undefined && (
              <>
                <p className="mt-2 px-2 text-xs font-medium text-muted-foreground">
                  {environment.name}
                </p>
                {environmentNav.map(({ label, href, exact }) => (
                  <Link
                    key={href}
                    href={href}
                    aria-current={active(href, exact) ? 'page' : undefined}
                    className={cn(
                      'rounded-md px-2 py-1.5 text-sm hover:bg-sidebar-accent',
                      active(href, exact) && 'bg-sidebar-accent font-medium',
                    )}
                  >
                    {label}
                  </Link>
                ))}
              </>
            )}
          </nav>
        )}
        <div className="mt-auto grid gap-2 border-t pt-3 text-sm">
          {auth !== null && (
            <div className="px-1">
              <p className="font-medium">{auth.name}</p>
              <p className="truncate text-xs text-muted-foreground">
                {auth.email} · {org.role}
              </p>
            </div>
          )}
          <Form action="/logout" method="post">
            <Button type="submit" variant="ghost" size="sm" className="w-full justify-start">
              <LogOutIcon /> Sign out
            </Button>
          </Form>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-2 border-b bg-background px-4 py-2.5 md:px-6">
          <nav aria-label="Breadcrumb" className="min-w-0">
            <ol className="flex flex-wrap items-center gap-1 text-sm text-muted-foreground">
              {trail.map((crumb, index) => (
                <li
                  key={crumb.href ?? `current:${crumb.label}`}
                  className="flex items-center gap-1"
                >
                  {index > 0 && <ChevronRightIcon className="size-3.5" aria-hidden />}
                  {crumb.href !== undefined && index < trail.length - 1 ? (
                    <Link href={crumb.href} className="hover:text-foreground hover:underline">
                      {crumb.label}
                    </Link>
                  ) : (
                    <span
                      aria-current={index === trail.length - 1 ? 'page' : undefined}
                      className="text-foreground"
                    >
                      {crumb.label}
                    </span>
                  )}
                </li>
              ))}
            </ol>
          </nav>
          <div className="ml-auto md:hidden">
            <select
              aria-label="Organization"
              className="h-8 rounded-lg border bg-background px-2 text-sm"
              value={org.slug}
              onChange={(event) => router.visit(routes.org(event.target.value))}
            >
              {organizations.map((candidate) => (
                <option key={candidate.slug} value={candidate.slug}>
                  {candidate.name}
                </option>
              ))}
            </select>
          </div>
        </header>
        <main id="main" className="mx-auto grid w-full max-w-6xl gap-6 p-4 md:p-6">
          {children}
        </main>
      </div>

      <output aria-live="polite" className="fixed right-4 bottom-4 z-50 grid w-80 gap-2">
        {toast !== null && (
          <div className="flex items-start gap-2 rounded-lg bg-foreground px-3 py-2 text-sm text-background shadow-lg">
            <span className="flex-1">{toast.message}</span>
            <button
              type="button"
              aria-label="Dismiss"
              className="opacity-70 hover:opacity-100"
              onClick={toast.dismiss}
            >
              <XIcon className="size-4" />
            </button>
          </div>
        )}
      </output>
    </div>
  );
}

/**
 * The page's flash `toast` (or the session `status` notice) as one dismissible toast that hides
 * itself after a few seconds. Keyed by the page's flash object, so the same message after another
 * visit shows again.
 */
function useToast(
  flash: Record<string, unknown> | undefined,
  status: string | null,
): { message: string; dismiss: () => void } | null {
  const toast = flash?.['toast'];
  const message = typeof toast === 'string' && toast !== '' ? toast : status;
  const [hidden, setHidden] = useState<unknown>(null);

  useEffect(() => {
    if (message === null || message === '') return undefined;
    const timer = setTimeout(() => setHidden(flash), 6000);
    return () => clearTimeout(timer);
  }, [flash, message]);

  if (message === null || message === '' || hidden === flash) return null;
  return { message, dismiss: () => setHidden(flash) };
}
