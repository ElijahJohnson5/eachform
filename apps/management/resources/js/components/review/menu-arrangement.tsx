import { cn } from 'cn';

/** One link of a menu sketch: a host entry or one of the tenant's feature pages. */
export type MenuFactLink =
  | { entry: string; label: string; reserved?: true }
  | { page: string; label: string };

/** A menu in order: links, and named groups of links. */
export type MenuSketch = (MenuFactLink | { group: string; items: MenuFactLink[] })[];

/** A `navigation.arrange` change fact (ADR-0041), as the policy derived it from the artifacts. */
export interface MenuArrangeFact {
  fact: 'navigation.arrange';
  menu: string;
  label: string;
  change: 'added' | 'changed' | 'removed';
  before: MenuSketch;
  after: MenuSketch;
  renamed: { entry?: string; page?: string; from: string; to: string }[];
  hidden: MenuFactLink[];
}

/** A `navigation.hide` change fact: host entries the change newly hides. */
export interface MenuHideFact {
  fact: 'navigation.hide';
  menu: string;
  label: string;
  entries: { entry: string; label: string }[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

export function isMenuArrangeFact(value: unknown): value is MenuArrangeFact {
  return (
    isRecord(value) &&
    value['fact'] === 'navigation.arrange' &&
    typeof value['menu'] === 'string' &&
    typeof value['label'] === 'string' &&
    Array.isArray(value['before']) &&
    Array.isArray(value['after']) &&
    Array.isArray(value['renamed']) &&
    Array.isArray(value['hidden'])
  );
}

export function isMenuHideFact(value: unknown): value is MenuHideFact {
  return (
    isRecord(value) &&
    value['fact'] === 'navigation.hide' &&
    typeof value['menu'] === 'string' &&
    Array.isArray(value['entries'])
  );
}

const lowerFirst = (text: string): string =>
  /^[A-Z][a-z ]/.test(text) ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;

function and(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
}

const quoted = (text: string): string => `“${text}”`;

/**
 * A menu arrangement in plain words: "Arranges the main menu: Jobs, Equipment, “Office”
 * (Customers and Team), then Customize. Shows Customers as “Clients”. Hides Team."
 */
export function describeMenu(fact: MenuArrangeFact): string {
  const menu = lowerFirst(fact.label);
  if (fact.change === 'removed') return `Gives ${menu} its usual order back.`;
  const parts = fact.after.map((item) =>
    'group' in item ? `${quoted(item.group)} (${and(item.items.map((l) => l.label))})` : item.label,
  );
  const order =
    parts.length === 0
      ? ''
      : parts.length === 1
        ? `: ${parts[0]}`
        : `: ${parts.slice(0, -1).join(', ')}, then ${parts.at(-1) ?? ''}`;
  const renamed =
    fact.renamed.length > 0
      ? ` Shows ${and(fact.renamed.map((r) => `${r.from} as ${quoted(r.to)}`))}.`
      : '';
  const hidden =
    fact.hidden.length > 0 ? ` Hides ${and(fact.hidden.map((link) => link.label))}.` : '';
  return `${fact.change === 'added' ? 'Arranges' : 'Changes the order of'} ${menu}${order}.${renamed}${hidden}`;
}

const linkKey = (link: MenuFactLink): string =>
  'entry' in link ? `entry:${link.entry}` : `page:${link.page}`;

/** Whether a sketch places any of the organization's own pages. */
function placesPages(items: MenuSketch): boolean {
  return items.some((item) =>
    'group' in item ? item.items.some((link) => 'page' in link) : 'page' in item,
  );
}

function Pill({ link, renamedFrom }: { link: MenuFactLink; renamedFrom?: string | undefined }) {
  const reserved = 'entry' in link && link.reserved === true;
  const own = 'page' in link;
  return (
    <li
      className={cn(
        'flex min-h-9 items-center justify-between gap-2 rounded px-3 py-1.5 text-sm',
        own
          ? 'border border-dashed border-seal bg-seal-soft'
          : 'border border-rule-strong bg-surface font-medium',
        reserved && 'text-graphite',
      )}
    >
      <span>{link.label}</span>
      {renamedFrom !== undefined ? (
        <span className="text-xs font-normal text-graphite">was {renamedFrom}</span>
      ) : null}
    </li>
  );
}

function Sketch({
  title,
  items,
  renamed,
}: {
  title: string;
  items: MenuSketch;
  renamed: ReadonlyMap<string, string>;
}) {
  return (
    <div className="grid content-start gap-2">
      <p className="text-xs font-medium text-graphite">{title}</p>
      <ul className="grid gap-1.5">
        {items.map((item) =>
          'group' in item ? (
            <li
              key={`group:${item.group}`}
              className="grid gap-1.5 rounded-md border border-rule bg-surface/60 p-2"
            >
              <span className="px-1 text-xs font-medium">{item.group} ▾</span>
              <ul className="grid gap-1.5">
                {item.items.map((link) => (
                  <Pill key={linkKey(link)} link={link} renamedFrom={renamed.get(linkKey(link))} />
                ))}
              </ul>
            </li>
          ) : (
            <Pill key={linkKey(item)} link={item} renamedFrom={renamed.get(linkKey(item))} />
          ),
        )}
      </ul>
    </div>
  );
}

/**
 * How a request changes the app's menus: each arrangement in a sentence and sketched before and
 * after, the app's own entries solid and the organization's pages dashed. Hiding an entry only
 * changes the menu; the app still decides who may open each page.
 */
export function MenuArrangements({ facts }: { facts: readonly unknown[] }) {
  const arranged = facts.filter(isMenuArrangeFact);
  if (arranged.length === 0) return null;
  const hides = facts.filter(isMenuHideFact);
  return (
    <div className="grid gap-5">
      {arranged.map((fact) => {
        const hostHidden = hides
          .filter((hide) => hide.menu === fact.menu)
          .flatMap((hide) => hide.entries.map((entry) => entry.label));
        const renamed = new Map(
          fact.renamed.map((r) => [
            r.entry === undefined ? `page:${r.page}` : `entry:${r.entry}`,
            r.from,
          ]),
        );
        return (
          <figure key={fact.menu} className="grid gap-3" data-testid="menu-arrangement">
            <figcaption className="text-[0.95rem] leading-relaxed text-pretty">
              {describeMenu(fact)}
            </figcaption>
            <div
              className="grid gap-4 rounded-md border border-rule bg-sunken p-3 sm:grid-cols-2"
              // The sentence above says all of it; the sketch is for the eye.
              aria-hidden
              data-testid="menu-sketch"
            >
              <Sketch title="Before" items={fact.before} renamed={new Map()} />
              <Sketch title="After" items={fact.after} renamed={renamed} />
            </div>
            {placesPages(fact.after) ? (
              <p className="text-sm text-graphite" data-testid="menu-pages-note">
                Dashed links are their own pages. The sketch shows them only where this arrangement
                places them; their other pages keep their usual place after the app’s links.
              </p>
            ) : null}
            {hostHidden.length > 0 ? (
              <p className="text-sm text-graphite" data-testid="menu-hidden-note">
                {and(hostHidden)} {hostHidden.length === 1 ? 'is' : 'are'} part of the app. Hiding a
                link only changes the menu: the app still decides who may open{' '}
                {hostHidden.length === 1 ? 'that page' : 'those pages'}, and a saved link still
                works for them.
              </p>
            ) : null}
          </figure>
        );
      })}
    </div>
  );
}

/** The menus and entry ids a request touches, for the technical details. */
export function menuIds(facts: readonly unknown[]): string[] {
  return facts.filter(isMenuArrangeFact).map((fact) => {
    const hidden = fact.hidden.map(linkKey);
    return hidden.length === 0 ? fact.menu : `${fact.menu} (hides ${hidden.join(', ')})`;
  });
}
