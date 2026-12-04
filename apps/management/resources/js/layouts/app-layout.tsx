import { Form, Head, Link, router, usePage } from '@inertiajs/react';
import { cn } from 'cn';
import {
  ActivityIcon,
  BoxesIcon,
  Building2Icon,
  ChevronsUpDownIcon,
  FileClockIcon,
  KeyRoundIcon,
  LayoutGridIcon,
  LogOutIcon,
  MenuIcon,
  MonitorIcon,
  MoonIcon,
  SunIcon,
  UsersIcon,
  XIcon,
} from 'lucide-react';
import { Dialog as DialogPrimitive } from 'radix-ui';
import { useEffect, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';

import { routes } from '@/lib/routes.ts';
import { saveTheme, storedTheme } from '@/lib/theme.ts';
import type { Theme } from '@/lib/theme.ts';
import type { AppRef, EnvironmentRef, OrgContext, SharedProps } from '@/types/index.ts';

export interface Crumb {
  readonly label: string;
  readonly href?: string;
}

export interface AppLayoutProps {
  /** The organization the page belongs to; the overview has none. */
  readonly org?: OrgContext;
  readonly app?: AppRef;
  readonly environment?: Pick<EnvironmentRef, 'name'> & Partial<Pick<EnvironmentRef, 'isTest'>>;
  /** Crumbs after the organization, application and environment ones. */
  readonly crumbs?: readonly Crumb[];
  readonly title: string;
  /** Live state of the subject, shown at the right of the top bar (generation sync, say). */
  readonly status?: ReactNode;
  readonly children: ReactNode;
}

const NO_CRUMBS: readonly Crumb[] = [];

interface NavItem {
  readonly label: string;
  readonly href: string;
  readonly icon?: ComponentType<{ className?: string }>;
  readonly exact?: boolean;
}

/** Shell of every signed-in page: navigation rail, scope path, flash toasts. */
export function AppLayout({
  org,
  app,
  environment,
  crumbs = NO_CRUMBS,
  title,
  status,
  children,
}: AppLayoutProps) {
  const page = usePage<SharedProps>();
  const { status: notice } = page.props;
  const path = page.url.split('?')[0] ?? page.url;
  const toast = useToast(page.flash, notice);
  const [menuOpen, setMenuOpen] = useState(false);

  useEffect(() => router.on('navigate', () => setMenuOpen(false)), []);

  const trail: Crumb[] = [];
  if (org !== undefined) {
    trail.push({ label: org.name, href: routes.org(org.slug) });
    if (app !== undefined) trail.push({ label: app.name, href: routes.app(org.slug, app.slug) });
    if (app !== undefined && environment !== undefined) {
      trail.push({
        label: environment.name,
        href: routes.environment(org.slug, app.slug, environment.name),
      });
    }
  }
  trail.push(...crumbs);

  const nav = <Navigation org={org} app={app} environment={environment} path={path} />;

  return (
    <div className="min-h-screen bg-paper text-ink lg:grid lg:grid-cols-[16rem_minmax(0,1fr)]">
      <Head title={org === undefined ? title : `${title}, ${org.name}`} />
      <a
        href="#main"
        className="sr-only z-50 rounded-md bg-ink px-3 py-2 text-surface focus:not-sr-only focus:fixed focus:top-2 focus:left-2"
      >
        Skip to content
      </a>

      <aside className="sticky top-0 hidden h-screen flex-col border-r border-rule lg:flex">
        {nav}
      </aside>

      <div className="flex min-w-0 flex-col">
        <header className="sticky top-0 z-30 flex min-h-13 items-center gap-3 border-b border-rule bg-paper/90 px-4 backdrop-blur-sm md:px-8">
          <DialogPrimitive.Root open={menuOpen} onOpenChange={setMenuOpen}>
            <DialogPrimitive.Trigger
              className="-ml-1.5 rounded-md p-1.5 text-graphite hover:bg-sunken hover:text-ink focus-visible:ring-3 focus-visible:ring-seal/35 focus-visible:outline-none lg:hidden"
              aria-label="Open navigation"
            >
              <MenuIcon className="size-5" />
            </DialogPrimitive.Trigger>
            <DialogPrimitive.Portal>
              <DialogPrimitive.Overlay className="fixed inset-0 z-40 bg-[#0b0e19]/50 data-[state=open]:animate-in data-[state=open]:fade-in-0 lg:hidden" />
              <DialogPrimitive.Content className="fixed inset-y-0 left-0 z-50 flex w-72 max-w-[85vw] flex-col border-r border-rule bg-paper shadow-2xl data-[state=open]:animate-in data-[state=open]:slide-in-from-left lg:hidden">
                <DialogPrimitive.Title className="sr-only">Navigation</DialogPrimitive.Title>
                <DialogPrimitive.Close
                  className="absolute top-3.5 right-3 rounded-md p-1 text-graphite hover:bg-sunken hover:text-ink"
                  aria-label="Close navigation"
                >
                  <XIcon className="size-4" />
                </DialogPrimitive.Close>
                {nav}
              </DialogPrimitive.Content>
            </DialogPrimitive.Portal>
          </DialogPrimitive.Root>

          <nav aria-label="Breadcrumb" className="min-w-0 flex-1">
            <ol className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-sm">
              {trail.map((crumb, index) => {
                const last = index === trail.length - 1;
                return (
                  <li
                    key={crumb.href ?? `current:${crumb.label}`}
                    className="flex min-w-0 items-center gap-1.5"
                  >
                    {index > 0 && (
                      <span aria-hidden className="text-rule-strong">
                        /
                      </span>
                    )}
                    {crumb.href !== undefined && !last ? (
                      <Link
                        href={crumb.href}
                        className="truncate text-graphite hover:text-ink hover:underline hover:decoration-rule-strong hover:underline-offset-4"
                      >
                        {crumb.label}
                      </Link>
                    ) : (
                      <span
                        aria-current={last ? 'page' : undefined}
                        className="truncate font-semibold text-ink"
                      >
                        {crumb.label}
                      </span>
                    )}
                  </li>
                );
              })}
            </ol>
          </nav>
          {status !== undefined && (
            <div className="hidden shrink-0 items-center gap-3 text-sm sm:flex">{status}</div>
          )}
        </header>

        <main
          id="main"
          className="mx-auto grid w-full max-w-[90rem] min-w-0 content-start gap-6 px-4 py-6 md:px-8 md:py-8"
        >
          {children}
        </main>
      </div>

      <output aria-live="polite" className="fixed right-4 bottom-4 z-50 grid w-80 gap-2">
        {toast !== null && (
          <div className="flex items-start gap-2.5 rounded-lg border-l-3 border-seal bg-ink px-3.5 py-2.5 text-sm text-surface shadow-[0_12px_32px_-8px_rgb(11_14_25/0.5)] motion-safe:animate-in motion-safe:slide-in-from-bottom-2">
            <span className="flex-1">{toast.message}</span>
            <button
              type="button"
              aria-label="Dismiss"
              className="opacity-60 hover:opacity-100"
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

function Navigation({
  org,
  app,
  environment,
  path,
}: {
  org: OrgContext | undefined;
  app: AppRef | undefined;
  environment: AppLayoutProps['environment'];
  path: string;
}) {
  const { auth, organizations } = usePage<SharedProps>().props;
  const active = (href: string, exact = false) =>
    exact ? path === href : path === href || path.startsWith(`${href}/`);

  const orgNav: NavItem[] =
    org === undefined
      ? []
      : [
          { label: 'Applications', href: routes.org(org.slug), icon: LayoutGridIcon, exact: true },
          { label: 'Members', href: routes.members(org.slug), icon: UsersIcon },
          { label: 'CLI tokens', href: routes.tokens(org.slug), icon: KeyRoundIcon },
          { label: 'Audit log', href: routes.audit(org.slug), icon: FileClockIcon },
        ];
  const environmentNav: NavItem[] =
    org !== undefined && app !== undefined && environment !== undefined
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

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-13 shrink-0 items-center gap-2.5 border-b border-rule px-5">
        <BrandMark />
        <Link href={routes.dashboard()} className="text-[1.02rem] font-bold tracking-[-0.01em]">
          Eachform
        </Link>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 py-4">
        <NavLink
          item={{ label: 'Overview', href: routes.dashboard(), icon: ActivityIcon, exact: true }}
          current={active(routes.dashboard(), true)}
        />

        {org === undefined ? (
          <NavGroup label="Organizations">
            {organizations.map((organization) => (
              <NavLink
                key={organization.slug}
                item={{
                  label: organization.name,
                  href: routes.org(organization.slug),
                  icon: Building2Icon,
                }}
                current={false}
              />
            ))}
          </NavGroup>
        ) : (
          <div className="grid gap-2">
            <OrgSwitcher org={org} />
            <nav aria-label="Organization" className="grid gap-px">
              {orgNav.map((item) => (
                <NavLink key={item.href} item={item} current={active(item.href, item.exact)} />
              ))}
            </nav>
          </div>
        )}

        {org !== undefined && app !== undefined && (
          <NavGroup label={app.name} icon={BoxesIcon} aria="Application">
            <NavLink
              item={{ label: 'Environments & features', href: routes.app(org.slug, app.slug) }}
              current={active(routes.app(org.slug, app.slug), true)}
            />
            {environment !== undefined && (
              <div className="mt-2 grid gap-px border-l border-rule pl-2">
                <p className="flex items-center gap-1.5 px-2 pb-1 font-mono text-[0.8rem] font-semibold text-ink">
                  {environment.name}
                  {environment.isTest === true && (
                    <span className="rounded-sm bg-dormant-soft px-1 font-sans text-[0.68rem] font-medium text-dormant">
                      test
                    </span>
                  )}
                </p>
                {environmentNav.map((item) => (
                  <NavLink key={item.href} item={item} current={active(item.href, item.exact)} />
                ))}
              </div>
            )}
          </NavGroup>
        )}
      </div>

      <div className="grid shrink-0 gap-3 border-t border-rule px-4 py-3.5">
        {auth !== null && (
          <div className="min-w-0">
            <p className="flex items-center gap-2 text-sm font-semibold">
              <span className="truncate">{auth.name}</span>
              {org !== undefined && (
                <span className="rounded-sm border border-rule px-1 text-[0.7rem] font-medium text-graphite">
                  {org.role}
                </span>
              )}
            </p>
            <p className="truncate text-xs text-graphite">{auth.email}</p>
          </div>
        )}
        <div className="flex items-center justify-between gap-2">
          <ThemeSwitch />
          <Form action="/logout" method="post">
            <button
              type="submit"
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-sm text-graphite hover:bg-sunken hover:text-ink focus-visible:ring-3 focus-visible:ring-seal/35 focus-visible:outline-none"
            >
              <LogOutIcon className="size-3.5" aria-hidden /> Sign out
            </button>
          </Form>
        </div>
      </div>
    </div>
  );
}

function NavGroup({
  label,
  icon: Icon,
  aria,
  children,
}: {
  label: string;
  icon?: ComponentType<{ className?: string }>;
  aria?: string;
  children: ReactNode;
}) {
  return (
    <nav aria-label={aria ?? label} className="grid gap-px">
      <p className="flex items-center gap-1.5 px-2 pb-1 text-xs font-semibold text-graphite">
        {Icon !== undefined && <Icon className="size-3.5" />}
        <span className="truncate">{label}</span>
      </p>
      {children}
    </nav>
  );
}

function NavLink({ item, current }: { item: NavItem; current: boolean }) {
  const Icon = item.icon;
  return (
    <Link
      href={item.href}
      aria-current={current ? 'page' : undefined}
      className={cn(
        'relative flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-graphite transition-colors hover:bg-sunken hover:text-ink focus-visible:ring-3 focus-visible:ring-seal/35 focus-visible:outline-none',
        current &&
          'bg-surface font-semibold text-ink shadow-[inset_0_0_0_1px_var(--rule)] before:absolute before:inset-y-1.5 before:-left-3 before:w-[3px] before:rounded-r-sm before:bg-seal hover:bg-surface',
      )}
    >
      {Icon !== undefined && <Icon className="size-4 shrink-0" />}
      <span className="truncate">{item.label}</span>
    </Link>
  );
}

function OrgSwitcher({ org }: { org: OrgContext }) {
  const { organizations } = usePage<SharedProps>().props;
  return (
    <label className="relative block">
      <span className="sr-only">Organization</span>
      <span
        aria-hidden
        className="pointer-events-none absolute inset-y-0 left-0 flex items-center pl-2.5"
      >
        <span className="flex size-6 items-center justify-center rounded-md bg-ink text-[0.72rem] font-bold text-surface">
          {org.name.slice(0, 1).toUpperCase()}
        </span>
      </span>
      <select
        id="org-switcher"
        className="h-11 w-full cursor-pointer appearance-none truncate rounded-lg border border-rule bg-surface pr-8 pl-11 text-sm font-semibold text-ink outline-none hover:border-rule-strong focus-visible:border-seal focus-visible:ring-3 focus-visible:ring-seal/20"
        value={org.slug}
        onChange={(event) => router.visit(routes.org(event.target.value))}
      >
        {organizations.map((candidate) => (
          <option key={candidate.slug} value={candidate.slug}>
            {candidate.name}
          </option>
        ))}
      </select>
      <ChevronsUpDownIcon
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-graphite"
      />
    </label>
  );
}

const THEMES: { value: Theme; label: string; icon: ComponentType<{ className?: string }> }[] = [
  { value: 'system', label: 'Match the system', icon: MonitorIcon },
  { value: 'light', label: 'Light', icon: SunIcon },
  { value: 'dark', label: 'Dark', icon: MoonIcon },
];

function ThemeSwitch() {
  const [theme, setTheme] = useState<Theme>(() => storedTheme());
  return (
    <fieldset className="flex rounded-md border border-rule p-0.5">
      <legend className="sr-only">Theme</legend>
      {THEMES.map(({ value, label, icon: Icon }) => (
        <label
          key={value}
          title={label}
          className={cn(
            'cursor-pointer rounded-sm p-1 text-graphite hover:text-ink has-focus-visible:ring-3 has-focus-visible:ring-seal/35',
            theme === value && 'bg-surface text-ink shadow-[0_0_0_1px_var(--rule)]',
          )}
        >
          <input
            type="radio"
            name="theme"
            value={value}
            checked={theme === value}
            onChange={() => {
              saveTheme(value);
              setTheme(value);
            }}
            className="sr-only"
          />
          <Icon className="size-3.5" aria-hidden />
          <span className="sr-only">{label}</span>
        </label>
      ))}
    </fieldset>
  );
}

/** A host block with a feature fitted into its corner: what Eachform does. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden className={cn('size-6 shrink-0', className)}>
      <rect x="2" y="2" width="20" height="20" rx="4" className="fill-ink" />
      <rect x="12" y="12" width="7" height="7" rx="1.5" className="fill-seal" />
    </svg>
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
