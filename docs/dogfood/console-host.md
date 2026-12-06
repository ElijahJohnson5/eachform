# The Console as an Eachform host (DF-7a)

**Plan:** `docs/plans/console-dogfood-plan.md` §4–§6 (DF-7) · **Before:** the DF-1 spike
(`spike.md`), whose hand-written client and handler this replaces.

The Console (`apps/management`) serves its own organizations' features through the Rust host SDK
(`crates/server-sdk`, `eachform-server`), like any other host. It is **off by default** (D7): with
`EACHFORM_CONSOLE_FEATURES` unset, nothing below exists at runtime and the Console is exactly the
product without features.

## How it fits together

| Piece              | Where                                           | What it does                                                                                                                                                                                                                       |
| ------------------ | ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract           | `src/eachform/contract.rs`, `resources.rs`      | Every registration, once: roles, permissions, seven read-only resources, three slots, `custom.page`, the main menu, `overview.main`, `features.addNote` (contract only), hooks on `publication.approve` and `installation.install` |
| Context            | `src/eachform/context.rs`                       | The trusted context from the session and the membership only: tenant = organization UUID, actor = user id with the membership role                                                                                                 |
| Adapter            | `src/http/handlers/eachform_host.rs`            | One route, `/api/eachform/{*rest}`: converts the request for the SDK and back; CSRF middleware lifted here only; body ≤ 16 KiB                                                                                                     |
| Startup and switch | `src/eachform/host.rs`, `src/app.rs`            | Builds and checks the SDK at startup when on; logs the switch; audits it when it changes                                                                                                                                           |
| Probe              | `src/bin/eachform-describe.rs`, `eachform.json` | Prints the probe answer for `eachform check`, `contracts sync` and `doctor`, without a database, runtime or running app                                                                                                            |
| Setup              | `src/console/console_setup.rs`                  | `console:setup`: provider organization, `console` app and environment, tenants, contract, runtime credential                                                                                                                       |
| Browser            | `resources/js/components/eachform/`             | One `EachformProvider` per page with the Console's component map; `ConsoleSlot` on the feature, review and overview pages                                                                                                          |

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

## Run it locally

From the repo root, with `mise run infra:up` and `mise run keys:dev` (it writes
`target/dev-keys/`). Commands marked _app_ run from `apps/management` inside `mise x --`, with the
environment `management:serve` sets (`DATABASE_URL`, `AWS_*`, the dev signing keys).

1. **Set up the provider** (_app_). Use your own account's email; outside production a missing
   one is created with password `password`:

   ```sh
   cargo run -q -p management -- migrate
   cargo run -q -p management -- eachform:seed-dev            # optional: acme and its users
   cargo run -q -p management -- console:setup --owner you@example.com
   ```

   It prints `EACHFORM_CONSOLE_ENVIRONMENT_ID` and, the first time only,
   `EACHFORM_CONSOLE_RUNTIME_TOKEN`. Run it again whenever organizations sign up (it maps them);
   `--tenant <slug>` maps only those, `--rotate-runtime-credential` replaces the token, `--json`
   prints one line.

2. **Start the Console's runtime** with a key of your choice (`openssl rand -hex 32`):

   ```sh
   printf '%s' "$EACHFORM_CONSOLE_RUNTIME_TOKEN" > target/console-runtime.token
   EACHFORM_RUNTIME_KEYS=console:<secret> cargo run -q -p eachform-runtime -- serve \
     --control-plane http://127.0.0.1:8000 --environment-id <EACHFORM_CONSOLE_ENVIRONMENT_ID> \
     --credential-file target/console-runtime.token --trust-root target/dev-keys/trust-root.json \
     --cache-dir target/console-runtime --listen 127.0.0.1:7272
   ```

3. **Turn features on** for the Console and restart it (`mise run management:serve`):

   ```sh
   EACHFORM_CONSOLE_FEATURES=on
   EACHFORM_CONSOLE_RUNTIME_URL=http://127.0.0.1:7272
   EACHFORM_CONSOLE_RUNTIME_KEY_ID=console
   EACHFORM_CONSOLE_RUNTIME_SECRET=<secret>
   # EACHFORM_CONSOLE_ALLOWED_ORIGINS defaults to APP_URL's origin
   ```

   Plain `http` is accepted only to a loopback runtime; a remote one is `https` (TLS 1.3, ML-KEM
   hybrid, ADR-0010), with `EACHFORM_CONSOLE_RUNTIME_CA_FILE` for a private CA.

4. **Check it** from `apps/management`: `eachform check` compares the committed exports
   (`eachform/contracts/console.{contract,catalog}.json`) with `eachform-describe`, and
   `eachform doctor` checks the route (`GET /api/eachform/slots` → 405) against the running app.
   After changing a registration: `eachform check --write`, then `console:setup` again (it
   registers and activates the new contract).

5. **Ship a feature to an organization** as the provider's owner (a CLI token from the Console's
   CLI tokens page, and a build worker running, as for any app):

   ```sh
   eachform ship apps/management/eachform/spike/console-release-checklist \
     --to <the organization's UUID> --grant features.read --app console --env development
   ```

   Open any of that organization's feature pages: the panel shows under the header, in the
   Console's own look, signed "Added by the feature …". With the runtime stopped, the page shows
   as it does without features.

6. **Break-glass**: set `EACHFORM_CONSOLE_FEATURES=off` and restart. Every slot shows the
   Console's default, and the audit log has `console.features.off`.

## What is not here yet (DF-7b and later)

- Feature storage for the Console's own features (`eachform.feature_storage` and the
  `eachform_storage` role, which `console:setup` will create), so panels with records, forms,
  pages and the submit route.
- Regions, menus and `custom.page` served (the SDK serves slots only today); the Console's rail
  rendering the menu profile; `features.addNote` invocation and the two guard hooks wired into
  their transactions (DF-6).
- A `console:dev` mise task that does steps 1–3 in one go.
