# The Console as an Eachform host (DF-7a, DF-7b, DF-7c)

**Plan:** `docs/plans/console-dogfood-plan.md` §4–§6 (DF-7) · **Before:** the DF-1 spike
(`spike.md`), whose hand-written client and handler this replaces.

The Console (`apps/management`) serves its own organizations' features through the Rust host SDK
(`crates/server-sdk`, `eachform-server`), like any other host. It is **off by default** (D7): with
`EACHFORM_CONSOLE_FEATURES` unset, nothing below exists at runtime and the Console is exactly the
product without features.

## How it fits together

| Piece              | Where                                                                     | What it does                                                                                                                                                                                                       |
| ------------------ | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Contract           | `src/eachform/contract.rs`, `resources.rs`                                | Every registration, once: roles, permissions, seven read-only resources, three slots, `custom.page`, the main menu, `overview.main`, `features.addNote`, hooks on `publication.approve` and `installation.install` |
| Context            | `src/eachform/context.rs`                                                 | The trusted context from the session and the membership only: tenant = organization UUID, actor = user id with the membership role                                                                                 |
| Adapter            | `src/http/handlers/eachform_host.rs`                                      | One route, `/api/eachform/{*rest}`: converts the request for the SDK and back; CSRF middleware lifted here only; body ≤ 16 KiB                                                                                     |
| Startup and switch | `src/eachform/host.rs`, `src/app.rs`                                      | Builds and checks the SDK at startup when on; logs the switch; audits it when it changes                                                                                                                           |
| Probe              | `src/bin/eachform-describe.rs`, `eachform.json`                           | Prints the probe answer for `eachform check`, `contracts sync` and `doctor`, without a database, runtime or running app                                                                                            |
| Setup              | `src/console/console_setup.rs`                                            | `console:setup`: provider organization, `console` app and environment, tenants, contract, policy, credential                                                                                                       |
| Browser            | `resources/js/components/eachform/`                                       | One `EachformProvider` per page with the Console's component map; `ConsoleSlot` on the feature, review and overview pages                                                                                          |
| Feature storage    | `src/eachform/storage.rs`, migration `2026_12_15`                         | `eachform.feature_storage` (the SDK's DDL) in the control database; the SDK's `PostgresStorage` on its own pool as the storage role (below)                                                                        |
| Pages              | `src/http/handlers/custom_pages.rs`, `resources/js/pages/custom/Show.tsx` | `GET /orgs/{org}/custom/{*path}`: every feature page, resolved server-side for the member, rendered with `EachformPage`                                                                                            |
| Access             | `src/eachform/access.rs`                                                  | `custom.page`'s rule (members of the organization) and the `app-records` access class for feature records                                                                                                          |
| Menu and region    | `src/eachform/layout.rs`, `resources/js/layouts/console-menu.ts`          | `console.main` in the shared props, rendered by the rail; `overview.main` on the application overview                                                                                                              |
| Submit audit       | `src/eachform/submit_audit.rs`                                            | Every feature form submit is `console.feature_submit.<written\|replayed\|refused>` in the audit log                                                                                                                |
| Action             | `src/eachform/notes.rs`, `action_audit.rs`, migration `2026_12_16`        | `features.addNote`: a note on a feature, in `feature_notes`; every call is `console.feature_action.<outcome>` in the audit log                                                                                     |
| Guard hooks        | `src/eachform/guards.rs`, migration `2026_12_16_000100`                   | `publication.approve` and `installation.install`, evaluated inside those writes' transactions; a fleet member's receipts in `console_guard_receipts`                                                               |

**Routes and base path.** The SDK's base path is `/api/eachform`. A browser request names its
organization right below it, `POST /api/eachform/orgs/{org}/slots`; the adapter strips
`orgs/{org}` so the SDK sees `/api/eachform/slots`. A path without an organization reaches the SDK
unchanged, so `eachform doctor`'s `GET /api/eachform/slots` gets the SDK's `405`. The SDK runs its
checks in its own order (method, `x-eachform-request`, fetch metadata, `Origin` allowlist, content
type, size, strict body), then asks the adapter's resolver who is calling: a guest gets the SDK's
JSON `401`; a signed-in user who is not a member, an organization that does not exist and a
request without an organization all get the same `404 {"error":"not_found"}`, and the runtime is
never called for them. The page learns its endpoint from the shared Inertia prop
`eachform.slotEndpoint`, present only while features are on and the user is a member.

**D4.** No guard hook and no replaceable region names a recovery path (suspend, disable,
rollback, kill, turn off, members, invitations, credentials, tokens, revoke). The check runs on
every SDK build, so such a registration stops the Console at startup, and
`tests/console_contract.rs` proves it. Settings, Members and Credentials are reserved menu entries
that a feature never moves or hides.

**D7.** `EACHFORM_CONSOLE_FEATURES`:

| Value                | Startup                                                                                                            | `/api/eachform/*`                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------- |
| unset                | nothing built, nothing logged                                                                                      | the plain 404 of any unknown path |
| `on` (`true`, `1`)   | SDK built and checked; a missing runtime setting or origin stops startup and names it (never the secret)           | served                            |
| `off` (`false`, `0`) | the **break-glass**: logged as a warning and audited (`console.features.off`) when it changed since the last start | the plain 404                     |
| anything else        | startup stops: a typo never half-works                                                                             | —                                 |

Use `off`, not unset, to turn features off where they were on: only `off` leaves an audit event.
Startup checks are configuration only (no database), so `migrate` and `console:setup` run with the
switch on.

## Feature storage, pages, the menu and the overview (DF-7b)

**Feature storage.** A default migration creates `eachform.feature_storage` with the SDK's own
DDL (`postgres_storage_sql`). `console:setup` creates the storage role, the user of
`EACHFORM_STORAGE_DATABASE_URL` (default `eachform_storage`), and grants it `CONNECT`, `USAGE` on
schema `eachform` and `SELECT, INSERT, UPDATE, DELETE` on that one table, nothing else (plan §5.3
condition 1); `PUBLIC` is revoked on both. Creating a role needs `CREATEROLE`: without it setup
prints the one `CREATE ROLE` an administrator runs (never a password) and exits 1 after its other
steps; run it again afterwards for the grants. With features on, the SDK gets its own
`PostgresStorage` on a small lazy sqlx pool from that URL, so nothing connects until a feature
reads or writes a record, and with features off nothing is built at all. A missing URL with
features on stops startup naming `EACHFORM_STORAGE_DATABASE_URL`.

Why its own pool and not a Laravel named connection: Laravel Rust 0.1.4 documents only
per-connection native access (`native_pool` is `doc(hidden)`, for its tests), and an adapter over a
named connection would rewrite the SDK's conformance-tested SQL. A pool from `laravel::db::sqlx` is
the same sqlx and rustls backend as Laravel's own pool, with the same TLS parameters in its URL:
one TLS story (TLS 1.3 enforced by the server; the X25519-only gap of `docs/phase1/pq-tls.md`
applies to both) and no new dependency.

**Pages** (`custom.page`). `GET /orgs/{org}/custom/{*path}` is every feature page; the Console has
no code per feature. The handler resolves the member from the session (never from the browser),
asks the SDK for the page at the path with the route context (`?app=<slug>`, the only field the
surface takes), and renders `custom/Show` with `@eachform/react`'s `EachformPage` and the Console's
components. Forms submit to `/api/eachform/orgs/{org}/page-submit`, which resolves the page again
before writing. The page trail is the Console's breadcrumbs; links between a feature's pages get
Console URLs from `EachformPageRoutes` and open through Inertia.

| Request                                                                                                                                                 | Answer                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| A page the member may open, at its own path                                                                                                             | the page                                        |
| A child page by its slug alone (`/custom/app-notes?app=x`)                                                                                              | redirect to its path, query kept                |
| No such page; an audience that leaves the member out; a path that is not the page's own; a bad route context; another organization's page; a non-member | the Console's ordinary 404, the same for all    |
| Records anchored to an application the organization does not have                                                                                       | 404 (the access class refuses, nothing renders) |
| The runtime cannot answer                                                                                                                               | a notice with the diagnostic id                 |
| Features off                                                                                                                                            | the plain 404; nothing runs                     |

Every member may list and open the organization's pages (a page's audience narrows that to
roles). Records go through one access class, `app-records`: records about one of the
organization's applications, anchored by the record's `app` field. Every member reads and lists
them; owners, engineers and publishers add and change them; viewers look. An application of
another organization is refused.

**Main menu** (`console.main`). Organization pages share the menu as the organization's menu
profile arranges it (`eachform.menu`). The rail shows Applications, Audit log and the feature
pages in the profile's order, labels and groups, and leaves hidden ones out; Members and CLI
tokens stay where they always are in Settings (Settings, Members and Credentials are reserved: a
profile that names one is refused whole and the menu is the default). Feature pages and renamed
entries say so to screen readers. Any failure (runtime down, a refused profile, a host bug) is the
rail's own menu, and without features the rail is exactly as before. Hiding an entry only takes it
off the rail: every page checks access as it always does.

**Overview** (`overview.main`). The application overview asks for its region with `{ app }`. A
feature's layout arranges the two host blocks (what needs attention, recent tenant activity, both
drawn by the Console with its own data) and adds read-only content around them; Environments
stays below. The default, on any failure, is the page as it was.

**Submit audit.** Every form a feature panel or page submits is an audit event,
`console.feature_submit.written`, `.replayed` or `.refused`, with the user as actor, the
organization the tenant id names, the record (`<feature>/<collection>/<id>`), the request's trace
id and the SDK's event in `current`.

**Context.** The trusted context is the organization and the member's role. The Console keeps no
time zone for users, so `TrustedContext::with_time_zone` is not used: date displays fall back to
the SDK's default.

**Installation index.** With `EACHFORM_CONSOLE_ENVIRONMENT_ID` (setup prints it) and the trust
root (`EACHFORM_TRUST_ROOT_FILE`), the SDK keeps the runtime's signed installation index: regions
and menus of organizations with nothing installed skip the runtime. The refresh starts with the
first request that uses the SDK, not at boot (`migrate` and `console:setup` boot the app too).

**Authoring.** `custom.page`, `overview.main`, `console.main`, `features.addNote` and the two
hooks are offered to feature authoring (catalog `authorable`), with what they mean.

**Surfaces ask for no permissions of their own (DF-8c).** The three slots, `custom.page` and
`overview.main` list none. What a panel or page may do is what its resources and actions need:
each keeps its own permission (`apps.read`, `features.notes.write`, …), the installation grants
it, and the runtime withholds a panel or page that reads or calls something not granted. So a page
asks only for what it reads: the release-notes fixture needs `apps.read`, not the seven read
permissions. Both host SDKs allow this since DF-8c: a surface's allowlisted resources and actions
must only be registered, and the catalog requires permissions only of resources and actions.

## The action and the guard hooks (DF-7c)

**`features.addNote`** (`src/eachform/notes.rs`) adds an internal note to a feature: input
`{ app, feature, note }` (slugs, 1 to 2,000 characters), output `{ id }`. Only `custom.page`
allowlists it, so a page's button, a form's `thenAction` or a page form's action step can call it;
a page that does needs `features.notes.write` granted (`--grant features.notes.write`), and pages
that do not are unaffected. No slot allowlists it yet; since slots list no permissions of their own
(DF-8c), one could without hiding the other panels of installations lacking that grant.

- **Who**: owners, engineers and publishers of the session's organization (`access::WRITERS`, the
  roles that write the organization's feature records, and the catalog's roles for the action).
  Viewers are refused (`action_denied`), as is an application or feature the organization does not
  have, the same way, so the answer says nothing about other organizations.
- **How**: the SDK runs one idempotency key at most once and keeps its outcome in feature
  storage; the run is one Console transaction that first looks for a note with the same key, so a
  retry after an unknown outcome finds the note instead of adding another (one note per
  organization and key, enforced by a unique index).
- **Audit**: every call, refused ones included, is `console.feature_action.<succeeded|replayed|
  denied|invalid_input|blocked|failed>` in the audit log, with the member as actor and the SDK's
  event (input digest, never the note) in `current`.
- **Where it shows**: the feature's page lists the newest 20 notes with their authors, for every
  member; the section appears once there is a note.
- **Review**: authorable, but `console:setup` sets the Console's environment to "Recommended"
  with no action switched on for use without review (D5), so a tenant change that uses it waits
  for review (`tests/console_setup_policy.rs`). A new page with its own records goes live on its
  own; a guard is always reviewed.

**Guard hooks** (`src/eachform/guards.rs`). Only two writes wait for a guard:

| Hook                   | Called in                                                                   | Input                                                          |
| ---------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `publication.approve`  | approving a tenant's publish request (Console review page, API, CLI)        | `app`, `environment`, `review`, `tenant`, `feature`, `version` |
| `installation.install` | installing or changing an installation (Console form, API, `eachform ship`) | `app`, `environment`, `tenant`, `feature`, `version`, `grants` |

The check runs inside the write's transaction, after the Console's own checks and before anything
is written, with the member's trusted context (tenant = their organization). Only an allowed
decision lets the write go on; it fails closed:

- **denied**: `422` with `code: guard_denied` and the guards' reasons as the message (API:
  `{message, code, details: {hook, reasons, traceId}}`); the review page shows it as its decision,
  the install form under the artifact. The Console, the API and the CLI get the same words.
- **no decision** (runtime down, past the hook's 100 ms deadline, a bad answer): `503`,
  `guard_unavailable`, unless the verified installation index (`EACHFORM_CONSOLE_ENVIRONMENT_ID`
  and `EACHFORM_TRUST_ROOT_FILE`) proves the organization has no guard on the hook; then the SDK's
  outage bypass allows it.
- **guard fleet** (`EACHFORM_CONSOLE_GUARD_FLEET=name=url,…`, the Console's runtime key): the first
  member evaluates, its outage is never bypassed, and its receipt is verified and stored with the
  write in `console_guard_receipts`. An allowed answer without a verifiable receipt blocks like no
  decision.

Never guarded (D4): approving a tenant's rollback request, rolling back, turning off and on, the
kill switch, guard rollout reports (suspending), members, invitations and credentials. An
install that changes nothing writes nothing and asks nothing; the publish policy's own install of a
tenant's change is not a provider install. With features `off`, no guard runs (the break-glass).
`tests/console_guards.rs` and `tests/console_guard_evidence.rs` cover each case against the fake
runtime (`tests/support/fake_guards.rs`).

**Try a release-checklist guard locally** (not run end to end in DF-7c: the tests script the
runtime). A guard is feature source with logic, built by the build worker; a guard-bearing release
also needs a provider suite for its hook (ADR-0026) before it can be approved:

1. A feature `console-release-guard` with `requires.hooks: { "installation.install": "^1.0.0" }`,
   `logic: { "installation.install": "hooks/before-install.ts" }` and a guard written like
   `examples/features/installation-compliance/hooks/before-complete.ts`:

   ```ts
   import { defineGuard } from '@eachform/guest';

   export const guard = defineGuard((envelope: { input: { feature: string; version: string } }) =>
     envelope.input.version.endsWith('.0.0')
       ? {
           allowed: false,
           reasonCode: 'release.checklist',
           message: 'Finish the release checklist before a major release.',
         }
       : { allowed: true },
   );
   ```

2. Push a suite for `installation.install` (`eachform suites`), then
   `eachform ship <dir> --to <the organization's UUID> --app console --env development`.
3. As a member of that organization, install a `x.0.0` release of any feature from the Console:
   the form says the guard's message, and `PUT …/installations/…` answers `422` with the same.
   Stop the runtime and try again: `503`, unless the installation index proves no guard.

## Run it locally

From the repo root, with `mise run infra:up` and `mise run keys:dev` (it writes
`target/dev-keys/`). Commands marked _app_ run from `apps/management` inside `mise x --`, with the
environment `management:serve` sets (`DATABASE_URL`, `AWS_*`, the dev signing keys).

**One command:** `mise run console:dev` runs `apps/management/scripts/console-dev.sh`, which does
steps 1–3 with `management:serve`'s environment. It mints the runtime key and storage
password into `target/console-dev/` (0700), migrates, runs `console:setup` for `$CONSOLE_OWNER`
(default `owner@eachform.test`), creates the storage role through the compose Postgres as
`$POSTGRES_SUPERUSER` when setup cannot, and runs the runtime (`:7272`), the queue worker and
scheduler, and management (`:8000`) with features on until Ctrl+C. The steps by hand:

1. **Set up the provider** (_app_). Use your own account's email; outside production a missing
   one is created with password `password`:

   ```sh
   cargo run -q -p management -- migrate
   cargo run -q -p management -- eachform:seed-dev            # optional: acme and its users
   EACHFORM_STORAGE_DATABASE_URL='postgres://eachform_storage:<password>@127.0.0.1:54320/eachform_control?<DATABASE_URL TLS params>' \
     cargo run -q -p management -- console:setup --owner you@example.com
   ```

   It prints `EACHFORM_CONSOLE_ENVIRONMENT_ID` and, the first time only,
   `EACHFORM_CONSOLE_RUNTIME_TOKEN`. Locally the database user lacks `CREATEROLE`, so the first
   run ends with the `CREATE ROLE` to run as the Postgres superuser (`docker compose -f
   infra/compose.yml exec -T postgres psql -U postgres -d postgres`, the statement on stdin); then
   run setup again. Run it again whenever organizations sign up (it maps them); `--tenant <slug>`
   maps only those, `--rotate-runtime-credential` replaces the token, `--json` prints one line.
   The first run also sets the environment's publish policy to "Recommended" (new pages and their
   own records go live on their own; `features.addNote`, guards, region replacements and anything
   unclassified wait for review). Once a person saves another policy, setup leaves it and says so.

2. **Start the Console's runtime** with a key of your choice (`openssl rand -hex 32`):

   ```sh
   printf '%s' "$EACHFORM_CONSOLE_RUNTIME_TOKEN" > target/console-runtime.token
   EACHFORM_RUNTIME_KEYS=console:<secret> cargo run -q -p eachform-runtime -- serve \
     --control-plane http://127.0.0.1:8000 --environment-id <EACHFORM_CONSOLE_ENVIRONMENT_ID> \
     --credential-file target/console-runtime.token --trust-root target/dev-keys/trust-root.json \
     --cache-dir target/console-runtime --listen 127.0.0.1:7272
   ```

3. **Turn features on** for the Console and restart it (`mise run management:serve`, and
   `mise run management:work`, which publishes the snapshots the runtime pulls):

   ```sh
   EACHFORM_CONSOLE_FEATURES=on
   EACHFORM_CONSOLE_RUNTIME_URL=http://127.0.0.1:7272
   EACHFORM_CONSOLE_RUNTIME_KEY_ID=console
   EACHFORM_CONSOLE_RUNTIME_SECRET=<secret>
   EACHFORM_CONSOLE_ENVIRONMENT_ID=<from setup>
   EACHFORM_STORAGE_DATABASE_URL=<as in step 1>
   # EACHFORM_CONSOLE_ALLOWED_ORIGINS defaults to APP_URL's origin
   ```

   Plain `http` is accepted only to a loopback runtime; a remote one is `https` (TLS 1.3, ML-KEM
   hybrid, ADR-0010), with `EACHFORM_CONSOLE_RUNTIME_CA_FILE` for a private CA.

4. **Check it** from `apps/management`: `eachform check` compares the committed exports
   (`eachform/contracts/console.{contract,catalog}.json`) with `eachform-describe`, and
   `eachform doctor` checks the route (`GET /api/eachform/slots` → 405) against the running app.
   After changing a registration: `eachform check --write`, then `console:setup` again (it
   registers and activates the new contract).

5. **Ship the fixture feature** to an organization as the provider's owner: a CLI token from the
   Console's CLI tokens page (scopes `contracts:write`, `drafts:write`, `builds:write`,
   `releases:approve`, `installations:write`) in `EACHFORM_TOKEN`, and a build worker running
   (`management build-worker:issue --operator you --name local` prints its token;
   `eachform-build-worker run --control-plane http://127.0.0.1:8000 --credential-file <file>`).
   The fixture, `console-release-notes`, is a plan
   (`apps/management/eachform/plans/console-release-notes.plan.json`) against the Console's
   committed catalog: a `notes` collection through `app-records`, a **Release notes** page (the
   organization's applications from `apps.list`, and the latest notes) with a child page per
   application to read and add notes, and a `console.main` profile that puts Release notes first
   and groups the audit log, renamed Audit history, under Records. From `apps/management`:

   ```sh
   eachform plan check eachform/plans/console-release-notes.plan.json
   eachform plan build eachform/plans/console-release-notes.plan.json \
     --out eachform/features/console-release-notes
   eachform ship eachform/features/console-release-notes --to <the organization's UUID> \
     --grant apps.read --collection notes --operations notes=read,list,create \
     --app console --env development --yes
   ```

   The pages read `apps.list`, so they ask for `apps.read` only (`custom.page` lists no
   permissions of its own), and the installation must grant the collection's operations: without
   `--operations` the runtime withholds the pages ("collection operation not granted"). `ship`
   warns about that before it asks, with the flags that fix it (`--collection notes --operations
   notes=read,list,create`), and `eachform doctor` (`EF0165`) and the tenant's status on the
   feature page say it for what is installed. Within one sync the organization's rail shows **Release notes** first; a note
   added on an application's page is in the list, in `eachform.feature_storage` (as the storage
   role) and in the audit log as `console.feature_submit.written`.

   The DF-1 spike's panel ships the same way:
   `eachform ship eachform/spike/console-release-checklist --to <UUID> --grant features.read`.

6. **Break-glass**: set `EACHFORM_CONSOLE_FEATURES=off` and restart. Every slot, page, menu and
   region shows the Console's default, and the audit log has `console.features.off`.

### Verified (2026-12-06)

On a throwaway control database with the stack above (management `:8173`, runtime `:7373`, a
build worker): `console:setup` without `CREATEROLE` printed the `CREATE ROLE`; after an
administrator ran it, setup granted the role. The CLI token came from the CLI tokens page in
Chromium. `plan build` wrote the bundle; `ship` pushed, built, approved and installed it (runtime
generation 2, then 3 with the collection operations). In Chromium as `owner@acme.test`: the rail
showed Release notes, Applications, then Records › Audit history (renamed); the Release notes page
listed Field Service and its notes; the child page at
`/orgs/acme/custom/release-notes/app-notes?app=fieldservice` added two notes (`page-submit` 200),
which the top page listed; the database had the records and two
`console.feature_submit.written` audit events with the user as actor. The script above ran by
hand on the same database (role creation, then a second run), the runtime activating the latest
generation.

## What is not here yet (DF-9 and later)

- The time zone in the trusted context (the Console stores none for users).
