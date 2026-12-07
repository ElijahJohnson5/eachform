import { Link, router, usePage } from '@inertiajs/react';
import { cn } from 'cn';
import {
  ActivityIcon,
  Building2Icon,
  ChevronsUpDownIcon,
  FileClockIcon,
  FileCode2Icon,
  HomeIcon,
  InboxIcon,
  KeyRoundIcon,
  LayoutGridIcon,
  PlugIcon,
  PuzzleIcon,
  ScaleIcon,
  ServerIcon,
  UsersIcon,
  WaypointsIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ComponentType, ReactNode } from 'react';

import { UnfinishedMark } from '@/components/eachform/console-studio.tsx';
import { menuSections } from '@/layouts/console-menu.ts';
import { routes } from '@/lib/routes.ts';
import type { AppNav, AppRef, OrgContext, SharedProps } from '@/types/index.ts';

interface NavItem {
  readonly label: string;
  readonly href: string;
  readonly icon: ComponentType<{ className?: string }>;
  readonly current: boolean;
  /** A count that waits on someone (reviews). */
  readonly count?: number;
  /** The item opens the selected environment's page. */
  readonly scoped?: boolean;
  /** Said to screen readers after the label (a feature page, a renamed entry). */
  readonly note?: string;
}

const KEY = 'eachform.environment';

function remembered(org: string, app: string): string | null {
  if (typeof localStorage === 'undefined') return null;
  return localStorage.getItem(`${KEY}.${org}.${app}`);
}

function remember(org: string, app: string, environment: string): void {
  if (typeof localStorage !== 'undefined')
    localStorage.setItem(`${KEY}.${org}.${app}`, environment);
}

/**
 * The environment environment-scoped links open: the page's own, else the last one chosen in this
 * browser, else the first. Choosing another on an environment page opens the same section there.
 */
function useEnvironment(
  org: string,
  app: AppNav | undefined,
  pageEnvironment: string | undefined,
  path: string,
): [string | undefined, (next: string) => void] {
  const slug = app?.slug ?? '';
  const names = (app?.environments ?? []).map((environment) => environment.name);
  const pick = (candidate: string | null | undefined) =>
    candidate !== null && candidate !== undefined && names.includes(candidate)
      ? candidate
      : undefined;
  const [chosen, setChosen] = useState<string | undefined>(() => pick(remembered(org, slug)));
  const selected = pick(pageEnvironment) ?? pick(chosen) ?? names[0];
  const known = pick(pageEnvironment) !== undefined;

  useEffect(() => {
    if (known && pageEnvironment !== undefined) remember(org, slug, pageEnvironment);
  }, [org, slug, pageEnvironment, known]);

  const choose = (next: string) => {
    remember(org, slug, next);
    setChosen(next);
    const base = routes.environment(org, slug, selected ?? '');
    if (selected === undefined || !(path === base || path.startsWith(`${base}/`))) return;
    const section = path.slice(base.length).split('/')[1];
    if (section === 'reviews') return;
    const target = routes.environment(org, slug, next);
    router.visit(section === undefined || section === '' ? target : `${target}/${section}`);
  };
  return [selected, choose];
}

/** The navigation rail: one organization, its application's jobs, then settings. */
export function Navigation({
  org,
  app,
  environment,
  path,
  brand,
}: {
  org: OrgContext | undefined;
  app: AppRef | undefined;
  environment: string | undefined;
  path: string;
  brand: ReactNode;
}) {
  const { organizations, nav, eachform } = usePage<SharedProps>().props;
  const menu = org === undefined ? undefined : (eachform?.menu ?? undefined);
  const studio = org === undefined ? undefined : (eachform?.studio ?? undefined);
  const apps = nav?.apps ?? [];
  const current =
    (app === undefined ? undefined : apps.find((candidate) => candidate.slug === app.slug)) ??
    (app === undefined && apps.length === 1 ? apps[0] : undefined) ??
    (app === undefined ? undefined : { ...app, environments: [], pendingReviews: 0 });
  const [selected, choose] = useEnvironment(org?.slug ?? '', current, environment, path);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-13 shrink-0 items-center gap-2.5 border-b border-rule px-5">
        {brand}
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 py-4">
        {org === undefined ? (
          <>
            <NavList
              label="Home"
              items={[
                {
                  label: 'All organizations',
                  href: routes.dashboard(),
                  icon: HomeIcon,
                  current: path === routes.dashboard(),
                },
              ]}
            />
            <NavList
              label="Organizations"
              visibleLabel
              items={organizations.map((organization) => ({
                label: organization.name,
                href: routes.org(organization.slug),
                icon: Building2Icon,
                current: false,
              }))}
            />
          </>
        ) : (
          <>
            <OrgSwitcher org={org} />
            {menu !== undefined && (
              <div className="grid gap-5" data-menu={menu.menu} data-menu-status={menu.status}>
                {menuSections(menu, org.slug, path).map((section, index) => (
                  <NavList
                    key={section.label ?? `links-${index}`}
                    label={section.label ?? 'Main menu'}
                    visibleLabel={section.label !== undefined}
                    items={[...section.links]}
                  />
                ))}
              </div>
            )}
            {current === undefined ? (
              <NavList
                label="Applications"
                visibleLabel
                items={[
                  ...(menu === undefined
                    ? [
                        {
                          label: 'All applications',
                          href: routes.org(org.slug),
                          icon: LayoutGridIcon,
                          current: path === routes.org(org.slug),
                        },
                      ]
                    : []),
                  ...apps.map((candidate) => ({
                    label: candidate.name,
                    href: routes.app(org.slug, candidate.slug),
                    icon: PuzzleIcon,
                    current: false,
                    count: candidate.pendingReviews,
                  })),
                ]}
              />
            ) : (
              <AppSection
                org={org.slug}
                app={current}
                apps={apps}
                selected={selected}
                choose={choose}
                path={path}
              />
            )}
            <SettingsSection
              org={org.slug}
              app={current}
              selected={selected}
              path={path}
              menu={menu !== undefined}
              customize={studio?.page}
            />
          </>
        )}
      </div>
    </div>
  );
}

function within(path: string, href: string): boolean {
  return path === href || path.startsWith(`${href}/`);
}

function AppSection({
  org,
  app,
  apps,
  selected,
  choose,
  path,
}: {
  org: string;
  app: AppNav;
  apps: AppNav[];
  selected: string | undefined;
  choose: (next: string) => void;
  path: string;
}) {
  const appHref = routes.app(org, app.slug);
  const envHref = (section: string) =>
    selected === undefined ? appHref : `${routes.environment(org, app.slug, selected)}/${section}`;
  const onEnvironment = (section: string) =>
    /\/environments\/[^/]+\//.test(path) &&
    path.split('/environments/')[1]?.split('/')[1] === section;

  const items: NavItem[] = [
    { label: 'Overview', href: appHref, icon: ActivityIcon, current: path === appHref },
    {
      label: 'Reviews',
      href: routes.reviews(org, app.slug),
      icon: InboxIcon,
      current: within(path, routes.reviews(org, app.slug)) || onEnvironment('reviews'),
      count: app.pendingReviews,
    },
    {
      label: 'Features',
      href: routes.features(org, app.slug),
      icon: PuzzleIcon,
      current:
        within(path, routes.features(org, app.slug)) ||
        within(path, `${appHref}/builds`) ||
        within(path, `${appHref}/artifacts`),
    },
    {
      label: 'Tenants & installs',
      href: envHref('installations'),
      icon: WaypointsIcon,
      current: onEnvironment('installations'),
      scoped: true,
    },
    {
      label: 'Activity',
      href: routes.activity(org, app.slug),
      icon: FileClockIcon,
      current: within(path, routes.activity(org, app.slug)),
    },
    {
      label: 'Contracts',
      href: envHref('contracts'),
      icon: FileCode2Icon,
      current: onEnvironment('contracts'),
      scoped: true,
    },
  ];

  return (
    <div className="grid gap-2">
      <div className="grid gap-1.5 px-1">
        {apps.length > 1 ? (
          <AppSwitcher org={org} app={app} apps={apps} />
        ) : (
          <p className="truncate px-1 text-[0.95rem] font-bold tracking-[-0.01em]">{app.name}</p>
        )}
        {app.environments.length > 0 && selected !== undefined && (
          <label className="relative flex items-center gap-2 rounded-md border border-rule bg-surface px-2 py-1 text-sm hover:border-rule-strong has-focus-visible:ring-3 has-focus-visible:ring-seal/25">
            <ServerIcon aria-hidden className="size-3.5 shrink-0 text-graphite" />
            <span className="sr-only">Environment</span>
            <select
              className="min-w-0 flex-1 cursor-pointer appearance-none truncate bg-transparent pr-5 font-medium text-ink outline-none"
              value={selected}
              onChange={(event) => choose(event.target.value)}
            >
              {app.environments.map((candidate) => (
                <option key={candidate.name} value={candidate.name}>
                  {candidate.name}
                  {candidate.isTest ? ' (test)' : ''}
                </option>
              ))}
            </select>
            <ChevronsUpDownIcon
              aria-hidden
              className="pointer-events-none absolute right-2 size-3.5 text-graphite"
            />
          </label>
        )}
      </div>
      <NavList label={app.name} items={items} />
    </div>
  );
}

function SettingsSection({
  org,
  app,
  selected,
  path,
  menu,
  customize,
}: {
  org: string;
  app: AppNav | undefined;
  selected: string | undefined;
  path: string;
  /** The main menu has Applications and Audit log (wherever its profile put them). */
  menu: boolean;
  /** Studio's page, for members who may use it (DF-8b). */
  customize: string | undefined;
}) {
  const items: NavItem[] = [];
  if (app !== undefined) {
    const environments = routes.environments(org, app.slug);
    const envBase =
      selected === undefined ? undefined : routes.environment(org, app.slug, selected);
    items.push({
      label: 'Environments',
      href: environments,
      icon: ServerIcon,
      current:
        path === environments ||
        (envBase !== undefined && path === envBase) ||
        /\/environments\/[^/]+$/.test(path),
    });
    if (envBase !== undefined) {
      items.push(
        {
          label: 'Publish policy',
          href: `${envBase}/policy`,
          icon: ScaleIcon,
          current: /\/environments\/[^/]+\/policy/.test(path),
          scoped: true,
        },
        {
          label: 'Runtime credentials',
          href: `${envBase}/credentials`,
          icon: KeyRoundIcon,
          current: /\/environments\/[^/]+\/credentials/.test(path),
          scoped: true,
        },
        {
          label: 'Integration guide',
          href: `${envBase}/guide`,
          icon: PlugIcon,
          current: /\/environments\/[^/]+\/guide/.test(path),
          scoped: true,
        },
      );
    }
  } else if (!menu) {
    items.push({
      label: 'Applications',
      href: routes.org(org),
      icon: LayoutGridIcon,
      current: path === routes.org(org),
    });
  }
  items.push(
    {
      label: 'Members',
      href: routes.members(org),
      icon: UsersIcon,
      current: within(path, routes.members(org)),
    },
    {
      label: 'CLI tokens',
      href: routes.tokens(org),
      icon: KeyRoundIcon,
      current: within(path, routes.tokens(org)),
    },
  );
  if (customize !== undefined) {
    items.push({
      label: 'Customize',
      href: customize,
      icon: UnfinishedMark,
      current: within(path, customize),
    });
  }
  if (!menu) {
    items.push({
      label: 'Audit log',
      href: routes.audit(org),
      icon: FileClockIcon,
      current: within(path, routes.audit(org)),
    });
  }
  return <NavList label="Settings" visibleLabel items={items} />;
}

function NavList({
  label,
  visibleLabel = false,
  items,
}: {
  label: string;
  visibleLabel?: boolean;
  items: NavItem[];
}) {
  return (
    <nav aria-label={label} className="grid gap-px">
      {visibleLabel && <p className="px-2 pb-1 text-xs font-semibold text-graphite">{label}</p>}
      {items.map((item) => (
        <NavLink key={`${item.label}:${item.href}`} item={item} />
      ))}
    </nav>
  );
}

function NavLink({ item }: { item: NavItem }) {
  const Icon = item.icon;
  const count = item.count ?? 0;
  return (
    <Link
      href={item.href}
      aria-current={item.current ? 'page' : undefined}
      className={cn(
        'relative flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm text-graphite transition-colors hover:bg-sunken hover:text-ink focus-visible:ring-3 focus-visible:ring-seal/35 focus-visible:outline-none',
        item.current &&
          'bg-surface font-semibold text-ink shadow-[inset_0_0_0_1px_var(--rule)] before:absolute before:inset-y-1.5 before:-left-3 before:w-[3px] before:rounded-r-sm before:bg-seal hover:bg-surface',
      )}
    >
      <Icon className="size-4 shrink-0" />
      <span className="min-w-0 flex-1 truncate">
        {item.label}
        {item.note !== undefined && <span className="sr-only"> ({item.note})</span>}
      </span>
      {count > 0 && (
        <span className="rounded-full bg-drift-soft px-1.5 text-xs leading-5 font-bold text-drift">
          {count}
          <span className="sr-only"> waiting</span>
        </span>
      )}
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

function AppSwitcher({ org, app, apps }: { org: string; app: AppNav; apps: AppNav[] }) {
  return (
    <label className="relative block">
      <span className="sr-only">Application</span>
      <select
        className="w-full cursor-pointer appearance-none truncate rounded-md bg-transparent px-1 pr-6 text-[0.95rem] font-bold text-ink outline-none focus-visible:ring-3 focus-visible:ring-seal/25"
        value={app.slug}
        onChange={(event) => router.visit(routes.app(org, event.target.value))}
      >
        {apps.map((candidate) => (
          <option key={candidate.slug} value={candidate.slug}>
            {candidate.name}
          </option>
        ))}
      </select>
      <ChevronsUpDownIcon
        aria-hidden
        className="pointer-events-none absolute top-1/2 right-1 size-3.5 -translate-y-1/2 text-graphite"
      />
    </label>
  );
}
