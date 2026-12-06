# ADR-0041: Navigation profiles: a host menu is a slot, a tenant's arrangement is a feature

- **Status:** tentative (implemented on `wp/e6-nav`; floors proposed, not yet reviewed)
- **Date:** 2026-12-06
- **Spec refs:** adaptive experience plan §11.2, §13, §6.2; ADR-0015 (plans), ADR-0027 (change
  facts), ADR-0031 (replaceable regions), ADR-0033 (tenant-owned features), ADR-0039, ADR-0040

## Context

E6 is "reshape, not just add". Regions (ADR-0031) let an organization rearrange a host screen.
The other thing every organization wants to reshape is the app's main menu. They want what they
use first, the rest grouped, a few links renamed into their own words ("Clients", "Gear"), and
what nobody uses out of the way. Their own feature pages should sit among the provider's links.
The plan asks for this to reuse what tenants already have: publish, History and Restore, the
publish policy, and Studio's in-place preview. It also asks for hard limits:

- Hiding is presentation, never authorization.
- A provider keeps some entries fixed.
- A profile never shows anyone a link the host would not.
- Any failure gives the host's own menu back.

## Decision

**A menu is a slot.** The provider declares a host menu with the server SDK:

```ts
eachform.navigation('app.navigation', {
  version: '1.0.0',
  label: 'The main menu',
  entries: [
    navEntry('jobs', { label: 'Jobs', href: '/jobs', reserved: true }),
    navEntry('customers', { label: 'Customers', href: '/customers' }),
    navEntry('team', { label: 'Team', href: '/team', roles: ['supervisor', 'admin'] }),
    navEntry('customize', {
      label: 'Customize',
      href: '/settings/customize',
      reserved: true,
      roles: ['admin'],
    }),
  ],
  pages: { surface: 'custom.page', href: (slug) => `/custom/${slug}` },
  catalog: { authorable: true },
});
```

How this is exported:

- The contract slot gains `menu: { entries: [{ id, label, reserved? }], pages? }`.
- The catalog slot carries the entries with labels, `reserved` and roles. Its context is the
  empty object, and a menu needs no permissions.
- An entry's `id` is its stable name. `href`, the roles and an optional `visible(context)` rule
  stay on the server; the visible rule is never exported.
- `doctor` reports EF0159 in two cases: a declared menu that no layout resolves, and a navigable
  page surface that no menu lists.

**The profile.** A tenant's arrangement is a plan section, `navigation: { <menu>: MenuProfile }`:

- `items` holds links (`{ entry }` or `{ page: <slug> }`, each with an optional `label`) and named
  groups (`{ group, items }`, which a host renders as a menu like More).
- `hidden` lists the links to leave out.
- Limits: at most 24 top-level items, 16 links per group, 6 groups and 64 names; a label is 1 to
  32 characters.
- The checker codes are `plan.navigation.*`:
  - `unavailable`
  - `entry_unknown`
  - `entry_reserved`
  - `pages`
  - `twice`
  - `group_twice`
  - `label_taken` (a warning)
  - `limits`
  - `empty`
- Lowering writes one deterministic menu tree, `navigation/<kebab>.json`:
  `{ protocol: 1, data: {}, root: { type: 'menu', items, hidden? } }`. The manifest names it in
  `ui` and `requires.slots`, and the description becomes "Rearranges: The main menu.".
- Plans without `navigation` lower to the same bytes as before. This is pinned by digest tests
  for the region plan and the reference guard plans.
- In a guard bundle, the template's `ui` names the profile by path. The build worker accepts and
  pins `navigation/<name>.json` beside the compiled guard.

**Stored as a tenant-owned feature.** Studio keeps the arrangement in a customization of the
organization's own (ADR-0033). It is the one that already arranges the menu, or the one this
browser started it in; otherwise Studio starts a new one called "Our menu". So the arrangement
is published, listed in History and restored exactly like any of the organization's own features.
The authoring operation is `arrangeMenu { menu, profile | null }`. `null` means the usual order
again, and the operation is its own inverse with the previous profile.

An arrangement that names nothing is refused (`plan.navigation.empty`), and a plan with nothing
in it is refused (`plan.empty`). So in a customization that only arranges this menu, "Usual
order" then Save menu does not drop the menu. Studio saves the usual order as an arrangement
instead: the first customizable link, named in its usual place, which lays the menu out exactly
as the usual order does. Publishing that gives the team the usual menu back
(Studio's `menu-save.ts` and `usualProfile`). This is how an organization undoes its arrangement
today, or turn "Our menu" off for the team in Studio (ADR-0042), which gives the usual menu back
at once and keeps the arrangement to turn on again.

**One profile per menu per tenant.** Like a region's layout, two installed features that both
arrange a menu cannot both apply, and which one wins must never depend on install order:

- The runtime refuses a snapshot with two occupants.
- Management refuses first, at install, publish binding, rollback and restore, with the code
  `navigation_occupied` (`region_occupancy.rs`, shared with `region_occupied`).
- The refusal names the feature in the way the way people see it (`studio_base::feature_name`),
  never by its id. The admin reads: "“Our menu” already arranges the main menu for your
  organization, and a menu has one arrangement at a time. Change the menu in “Our menu”, or give
  the main menu its usual order there first."
- The provider reads what they can do instead: install a version without that arrangement, or
  leave it to the organization in Studio.
- Only enabled installations count (ADR-0042): turning an arrangement off frees the menu, and
  turning it on again is refused while another arrangement holds it, naming that one ("Turn “Our
  menu” off first, or change the menu there.").

**Resolution: visibility first, then the profile.**
`eachform.resolveNavigation(context, { menu?, preview?, signal? })` works in this order:

1. It computes what this person may see _before_ any profile: each entry's roles and `visible`
   rule, and the organization's navigable pages through the same authorization as
   `listNavigation`.
2. Only then does it apply the installed profile with `arrangeMenu`. The order is: leading
   reserved entries, the profile's items (each link only if visible, under its label; a group
   only with at least one visible link), customizable entries and pages the profile does not
   name in their usual order, then trailing reserved entries.

What the profile can and cannot do:

- It can only order, rename, group and leave out links the person was already going to see.
- Naming an invisible entry shows nothing.
- Naming a reserved entry changes nothing: it keeps its place, name and visibility whatever the
  profile says.
- Hidden entries keep their routes and their access checks. A saved link still opens for anyone
  the host allows, and is still refused to anyone it doesn't. The reference app's Team page
  checks the role on every request.

**Fallback.** The host's default menu renders in all of these cases:

- the index proves no tenant panel for the menu (no runtime call);
- no profile is installed;
- the profile is disabled, withheld or invalid;
- the runtime is unavailable;
- the call passes the bounded timeout (450 ms default, as for regions);
- the person is signed out.

`NavigationMenu.status` says `default` or `customized`, and `reason` says why it is the default.

**Preview in place.** For an admin, `resolveNavigation(…, { preview: true })` adds the _basis_:
the menu's declaration, the entries and pages they may see, and the installed profile. It is
given to admins only.

- Studio's menu editor writes its profile into the tab's `draftOverride.menus`.
- `useNavigationMenu(resolved)` lays the same basis out with the draft. The menu behind the
  drawer shows the arrangement as it changes, dashed and marked "Draft menu", only to that
  admin, in that tab.
- `useNavigationMenu` also publishes the basis (`useMenuBasis`), so Studio knows the menu is
  there ("Customize the menu") and what the organization's pages are called.

**Policy.** Two change-fact classes:

- `navigation.arrange`: a menu whose profile is added, changed or dropped, with before and after
  sketches, the renamed links and the hidden links.
- `navigation.hide`: host entries newly hidden that the tenant saw before.

Preset defaults:

| Change                                                   | Fact                 | Open   | Recommended | Review everything |
| -------------------------------------------------------- | -------------------- | ------ | ----------- | ----------------- |
| Reorder, rename, group, place or hide the tenant's pages | `navigation.arrange` | permit | permit      | review            |
| Hide one of the provider's entries                       | `navigation.hide`    | permit | **review**  | review            |

- Reordering, renaming, grouping and placing the organization's own pages are `presentation`:
  nothing changes about data, access or the provider's routes.
- Hiding one of the _provider's_ entries is also presentation, but it changes what a whole team
  finds in the provider's product ("where did Team go?" lands on the provider's support).
  Recommended routes it to review once (rule `hidden-menu-entries`). After that, arranging and
  hiding the organization's own pages go live on their own.
- Hiding a feature page of the organization's own is only `navigation.arrange`.

**Proposed floors: none.** Unlike guards and regions, a profile cannot take over the provider's
screens or stop the provider's actions. It cannot reach a reserved entry. It is undone instantly
by disabling or restoring. A provider who wants every arrangement reviewed picks Review
everything or adds a rule. If a later review asks for one, the candidate is
`navigation.hide: review` as a floor. It is not adopted here because it would make Open less
open without protecting data or access.

**Console and Studio wording.** Neither shows ids or slot names outside the technical details.

- The Console review shows "How the menu changes": one sentence and a before/after sketch. For
  example: "Arranges the main menu: Jobs, Equipment, “Office” (Equipment attention and Clients),
  then Customize. Shows Customers as “Clients”. Hides Team."
- Change facts know a feature page only by its slug, so the sketch names a page in slug words
  ("Equipment attention" for `equipment-attention`, whose menu label is "Equipment needing
  attention"), and shows the organization's pages only where the arrangement places them. When
  it places any, the review says so: "Dashed links are their own pages. The sketch shows them
  only where this arrangement places them; their other pages keep their usual place after the
  app’s links." Labelling pages from the tenant's installed features is a follow-up.
- When a provider entry is hidden, it adds: "Team is part of the app. Hiding a link only changes
  the menu: the app still decides who may open that page, and a saved link still works for them."
- Menu ids appear only under the collapsed technical details.
- Studio's publish review lists "Arranges the main menu." and "Hides “Team” from the main menu.".

## Alternatives considered

- **Navigation as a per-tenant setting in management** (not a feature). This would need its own
  history, restore, policy and preview path, all of which features already have. It was rejected
  for duplication, and because the plan asks for reuse.
- **A profile that lists the full menu** (every entry, in order). It is brittle when the provider
  adds an entry, because the new entry would be missing until the tenant edits again. Unnamed
  entries and pages keep their usual order after the named ones, and Studio saves the shortest
  profile that lays the menu out the same way.
- **Profiles that may name reserved entries or add links.** This was rejected: the provider has
  to be able to keep entries fixed, and a profile must never be a way to show a link.
- **Applying the profile on the client only.** The server would then send links the person may
  not see. Instead resolution happens on the server after visibility, and the client only
  re-lays out the admin's own basis for preview.

## Consequences

- Hosts declare menus once and render whatever `resolveNavigation` returns. The default is their
  own menu, so turning the feature off, or any failure, costs nothing.
- An organization's arrangement is an ordinary feature of its own: History and Restore work on
  it, and publishing the usual order gives the default back. The host operator's kill switch
  (ADR-0008) withholds it like any feature. The organization turns it off and on in Studio, and
  the provider can turn it off from management (ADR-0042).
- Another customization that tries to arrange the same menu is refused at publish with a name the
  admin recognizes. Studio sends the admin to "Our menu" instead.
- The reference app's phone menu button now reads "Menu" (it holds host entries too, not only
  feature pages), and its header has Customers and Team pages.
- The reference contract and catalog changed, so every reference plan was re-pinned.

## Verification

- Protocol: Rust and TS conformance fixtures for menu trees (`menu-profile`, `menu-hide-only`)
  and the invalid ones; `change_facts_navigation.rs`.
- Checker, lowering and digests: `navigation-plans.test.ts`, `navigation-reference.test.ts`,
  `region-guard-plans.test.ts`.
- Runtime occupancy unit tests; build-worker `menu_profiles_are_pinned_beside_the_guard`.
- Server SDK: `navigation.test.ts` covers visibility before profile, reserved entries, two
  occupants, no profile, a slow or failing runtime (the timeout) and signed out.
- React SDK: `navigation-menu.test.tsx`.
- Studio: `menu-arrange.test.ts`, `menu-save.test.ts`, and `menu-editor.test.tsx` for keyboard
  reorder, announcements, focus, Escape, locked entries, the in-place override and a refused save.
- Management: `tests/navigation_occupancy.rs` and `menu-arrangement.test.tsx`.
- Authoring evals: six menu cases.
- End to end, `tests/e2e/src/studio-navigation.e2e.ts`:
  - the admin arranges, previews in place and publishes after the Console review;
  - supervisors get the menu on desktop and phone;
  - Birch is unchanged;
  - Team's URL still opens for a supervisor and is refused to a technician;
  - a second arrangement is refused naming “Our menu”;
  - publishing the usual order from the editor gives the default back.
