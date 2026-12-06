# DF-1 spike: the Console as an Eachform host, by hand

**Date:** 2026-12-06 · **Branch:** `wp/df-1-spike` (from `wp/df-0-decisions`) · **Plan:**
`docs/plans/console-dogfood-plan.md` §6 DF-1 · **ADR:** 0044 (tentative)

> **Superseded by DF-7a** (`console-host.md`): the hand-written runtime client and handler below
> are replaced by the Rust host SDK, and `eachform:console-spike-setup` by `console:setup`. This
> record stays as the evidence of what Laravel Rust could do.

**Result: every item held.** Laravel Rust 0.1.4 can do everything the Rust host SDK needs for a
slot: a catch-all route, a raw JSON body, a session-derived trusted context, an outgoing signed
call with a verified response MAC, a runtime that pulls from the same management that calls it,
an `@eachform/react` slot in an Inertia page, and a second database pool under a role of its own.
Nothing had to be stopped. The Node companion fallback (plan §8) is not needed.

Everything sits behind `EACHFORM_CONSOLE_FEATURES` (default off). Off, the host route answers the
same 404 as any unknown path, the feature page gets `eachform: null` and renders nothing extra,
and no runtime setting is read.

## What held

| #   | Item                                                                     | Result   | Evidence                                                                                                                                                                                                             |
| --- | ------------------------------------------------------------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Catch-all route, session auth, same origin, CSRF header, buffered JSON   | **held** | `POST /api/eachform/orgs/{org}/{*rest}` → `handlers/eachform_host.rs`; tests `browser_checks_come_before_anything_else`, `identity_comes_only_from_the_session`; Chromium posts through it (below)                   |
| 2   | Trusted context from the session only; uniform 404 for non-members       | **held** | `actions/eachform_host.rs::trusted`; the fake runtime records `tenantId` = org UUID and `actor` = `{ id: user id, roles: [membership role] }`; a body with `tenantId` is 400; a non-member and a missing org are 404 |
| 3   | Signed outgoing `POST /v1/resolve-slot`, MAC verified first, fail closed | **held** | `services/console_runtime.rs`; tests against a real loopback fake runtime: bad MAC, signed 500, timeout, wrong trace id all give `503 { error: "unavailable", diagnosticId }`; with the real runtime stopped too     |
| 4   | A runtime for app `console` pulling from this same management            | **held** | `eachform:console-spike-setup`; real CLI `ship` (build worker, approval, signed snapshot); runtime generation 1 (contract) → 2 → 3 (install with grant); restart restores generation 3 from its cache                |
| 5   | The slot on the Console's feature page with `@eachform/react`            | **held** | `components/eachform-slot.tsx` in `features/Show.tsx`; Chromium: Acme (mapped) sees "Release checklist", Eachform (not mapped) gets `{"panels":[]}` and the page is unchanged                                        |
| 6   | Second database pool under a separate role, scoped to feature storage    | **held** | `feature_storage` connection (`config/database.rs`) and `eachform:console-spike-storage`: read/write/delete on `eachform.feature_storage`; Postgres refuses control tables, `CREATE`, `SET ROLE`                     |

## What was built (all in `apps/management`)

| Path                                                                                                                 | What                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/config/console_features.rs`                                                                                     | `EACHFORM_CONSOLE_FEATURES` (default `false`), `EACHFORM_CONSOLE_RUNTIME_URL`/`_KEY_ID`/`_SECRET`, app id, environment, allowed origins, timeout |
| `src/services/console_runtime.rs`                                                                                    | The signed runtime client: loopback `http` only, redirects off, bounded body, deadline, MAC before parse                                         |
| `src/actions/eachform_host.rs`                                                                                       | Trusted context, the one registered slot and its context check, `resolve-slot`, panel filtering                                                  |
| `src/http/handlers/eachform_host.rs`, `src/routes/web.rs`                                                            | The catch-all route and the TS SDK's browser checks, in its order                                                                                |
| `src/http/handlers/features.rs`, `resources/js/components/eachform-slot.tsx`, `resources/js/pages/features/Show.tsx` | `eachform.slotEndpoint` prop and `EachformProvider` + `FeatureSlot` for `feature.details.sidebar`                                                |
| `src/console/console_spike.rs`                                                                                       | `eachform:console-spike-setup --tenant-org <slug>` (provider org `eachform`, app `console`, tenant mapping, tokens)                              |
| `src/console/console_spike_storage.rs`, `src/config/database.rs`                                                     | The optional `feature_storage` pool (`EACHFORM_STORAGE_DATABASE_URL`) and its probe                                                              |
| `eachform/contracts/console.contract.json`                                                                           | The Console's contract: one slot `feature.details.sidebar` (`{ feature }` context, permission `features.read`)                                   |
| `eachform/spike/console-release-checklist/`                                                                          | The trusted fixture: a declarative bundle (ADR-0017), static text, `features.read`                                                               |
| `tests/console_host.rs`, `tests/support/fake_runtime.rs`                                                             | 7 tests; the fake runtime is a real loopback HTTP/1.1 server that verifies each request signature and MACs its answers                           |

## Versions

laravel-rust 0.1.4 (its HTTP client is reqwest 0.13.5), rustc 1.100.1, node 26.14.0, pnpm 12.25.1,
Playwright 1.65.1 (Chromium from `e2e:browsers`), Docker 29.8.0, Postgres and SeaweedFS from
`mise run infra:up`. No new dependency: the runtime client uses Laravel's own HTTP client, the
tests add only the `net`, `time` and `rt` features of the workspace's `tokio` to management's
dev-dependencies.

## Commands and results

### Tests

```sh
mise run infra:up
CARGO_BUILD_JOBS=8 mise run management:test -- -E 'binary(console_host)'   # 7 passed
CARGO_BUILD_JOBS=8 mise run management:test                                 # 254 passed, 0 skipped
```

### Manual end-to-end run

Run on its own control database (`eachform_control_df1`, owned by `eachform_control_test`) so the
dev database and its seeded tokens were untouched. Ports: management 8100, runtime 7272. Secrets
lived in a 0700 scratch directory and never on a command line.

```sh
# 1. Binaries and database
CARGO_BUILD_JOBS=8 cargo build -p management -p eachform-runtime -p eachform-build-worker --bins --locked
docker compose -f infra/compose.yml exec -T postgres \
  psql -U "$POSTGRES_USER" -d postgres -c 'CREATE DATABASE eachform_control_df1 OWNER eachform_control_test'

# 2. Management's environment (inside `mise x --`, so .env is loaded): what management:serve sets
#    (APP_ENV=local, AWS_* for SeaweedFS, QUEUE_CONNECTION=database, CACHE_STORE=database, the dev
#    signing keys), plus
APP_URL=http://127.0.0.1:8100
DATABASE_URL=postgres://eachform_control_test:…@127.0.0.1:54320/eachform_control_df1?sslmode=verify-full&sslrootcert=$PGSSLROOTCERT
EACHFORM_CONSOLE_FEATURES=true
EACHFORM_CONSOLE_RUNTIME_URL=http://127.0.0.1:7272
EACHFORM_CONSOLE_RUNTIME_KEY_ID=df1
EACHFORM_CONSOLE_RUNTIME_SECRET=<openssl rand -hex 32>

# 3. Data (from apps/management)
management migrate --force                               # 27 migrations
management eachform:seed-dev                             # acme, its users, fieldservice/development
management eachform:console-spike-setup --tenant-org acme
#   → {"organization":"eachform","app":"console","environment":{"id":…,"name":"development"},
#      "tenant":{"externalId":"<acme's UUID>",…},"tokens":{"runtime","cli","buildWorker"}}

# 4. Processes
management serve --port 8100 & management queue:work & management schedule:work &
EACHFORM_RUNTIME_KEYS=df1:<secret> eachform-runtime serve --control-plane http://127.0.0.1:8100 \
  --environment-id <id> --credential-file <runtime token file> --trust-root target/dev-keys/trust-root.json \
  --cache-dir <dir> --poll-interval 2 --listen 127.0.0.1:7272 &
eachform-build-worker run --control-plane http://127.0.0.1:8100 --credential-file <worker token file> --worker-id df1-spike &

# 5. The fixture, with the Eachform owner's CLI token (EACHFORM_API_URL=http://127.0.0.1:8100)
eachform contracts push apps/management/eachform/contracts/console.contract.json --app console --env development
eachform contracts activate sha256:b1ecd621… --app console --env development
eachform ship apps/management/eachform/spike/console-release-checklist --to <acme's UUID> \
  --grant features.read --app console --env development --yes --json
#   → version 1.0.1, installation enabled, grants ["features.read"]; runtime generation 3 active

# 6. A feature page for Acme to open (Acme owner's token): a draft is enough
eachform feature push examples/features/installation-compliance --app fieldservice

# 7. Chromium (Playwright): sign in, open the page, record /api/eachform/* responses
```

Chromium results:

| Who                                | Page                                                             | `POST …/slots`                             | Slot shows                   |
| ---------------------------------- | ---------------------------------------------------------------- | ------------------------------------------ | ---------------------------- |
| `owner@acme.test` (mapped tenant)  | `/orgs/acme/apps/fieldservice/features/installation-compliance`  | 200, one panel `console-release-checklist` | "Release checklist" and text |
| `owner@eachform.test` (not mapped) | `/orgs/eachform/apps/console/features/console-release-checklist` | 200, `{"panels":[]}`                       | nothing (the page as before) |
| either, runtime stopped            | as above                                                         | 503 `unavailable` with a `diagnosticId`    | nothing (the page as before) |

Timings from management's request log: the slot route answered in 8–23 ms with the runtime up
(the runtime resolved in 0.2–0.5 ms from its snapshot, no call to management). With the runtime
stopped, "connection refused" answered in about 7 ms; three later attempts hit the 1 s deadline
instead (the old process was still shutting down) and also rendered the default.

Storage pool (role `eachform_storage_df1`: `LOGIN`, `USAGE` on schema `eachform`, `SELECT,
INSERT, UPDATE, DELETE` on `eachform.feature_storage` only; schema and table created by the
migration role with `postgresStorageSql`'s exact DDL, `PUBLIC` revoked):

```text
$ EACHFORM_STORAGE_DATABASE_URL=postgres://eachform_storage_df1:…@127.0.0.1:54320/eachform_control_df1?sslmode=verify-full&sslrootcert=… \
  management eachform:console-spike-storage
control pool role: Some("eachform_control_test"); storage pool role: Some("eachform_storage_df1")
  refused: permission denied for table users (Connection: feature_storage, …)
  refused: permission denied for schema eachform (Connection: feature_storage, …)
  refused: permission denied to set role "eachform_control_test" (Connection: feature_storage, …)
held: different roles
held: storage writes eachform.feature_storage
held: storage reads it back
held: storage deletes it
held: storage cannot read control tables
held: storage cannot create tables
held: storage cannot become the control role
held: the control pool still works beside it
```

## Findings

### Laravel Rust (for `docs/phase3/management.md`'s gap list)

- **Catch-all routes work**: `{*rest}` after a normal parameter, read as `Params<(String, String)>`.
- **Session auth without the redirect**: outside the `Authenticate` group, `request.user::<User>()`
  gives `Option<User>`, so the route decides its own order (CSRF and origin first, then 401) and
  answers JSON. `Authenticated<User>` would redirect or 401 before the SDK's checks ran.
- **CSRF**: the `web` group's `PreventRequestForgery` wants a Laravel token unless the browser
  sends `Sec-Fetch-Site: same-origin`. `@eachform/react` sends no Laravel token, and Laravel's
  docs warn that browsers may not send fetch metadata over plain `http`. `.without_middleware::<PreventRequestForgery>()`
  on the one route works; the SDK's own checks (custom header, `Sec-Fetch-Site`, `Origin`
  allowlist) then do the job, as in a TS host. Keeping Laravel's middleware and passing
  `createBrowserClient({ fetch })` that adds `X-CSRF-TOKEN` is the alternative.
- **Raw body**: `request.content()` is the exact bytes. It is buffered first (gap M2, 2 MB by
  default), so the 16 KiB limit is checked after buffering. DF-7 can add
  `LimitBody::bytes(16_384)` to the route.
- **Outgoing HTTP from a handler**: Laravel's client (`laravel::http::client`) is enough. A
  dedicated `Client` with `configure_transport(|t| t.redirect(Policy::none()))` (a redirect would
  be a request nobody signed), `.stream()` and `chunks()` to cap the body, and
  `laravel::task::timeout` for one deadline over the whole call (the client's own timeout applies
  per chunk when streaming). It uses the process's rustls provider, which `tls.rs` sets to
  aws-lc-rs with TLS 1.3 and X25519MLKEM768 only, so an `https` runtime would get ADR-0010's TLS.
  Not exercised: the spike accepts loopback `http` only.
- **`Section<T>`** is not in the prelude: `use laravel::config::Section`.
- **`laravel::now()` panics outside the application** (a raw `tokio::spawn` in a test). The fake
  runtime uses `SystemTime`. The SDK should take a clock, not call Laravel.
- **A second pool**: `Database::add_connection` in `config/database.rs` and `db::connection(name)`
  work beside the default pool; `bytea` binds from `Vec<u8>`. Its TLS is sqlx's ring provider,
  so no ML-KEM (the known gap recorded in `tls.rs` and `docs/phase1/pq-tls.md`). Not tested:
  `db::transaction` on a named connection, which DF-5's compare-and-set needs.
- **A service built from config**: `app.singleton(async |app| …from_config(section))`, resolved
  in the handler, and resolved in `booted` when the flag is on, so a bad runtime setting stops
  startup, as the signer does.

### Self-hosting and startup order

- No loop at request time: a Console request calls the runtime, which answers from its snapshot.
  The runtime's pulls are asynchronous.
- Order on a fresh stack: management (web, queue worker, scheduler) → setup command → runtime.
  The runtime may also start first: it reports `unknown`, and the Console renders defaults until
  a snapshot activates. A restarted runtime restored generation 3 from its cache at once.
- Snapshots need management's queue worker and scheduler, as for any provider.
- `eachform:console-spike-setup` reuses `seed_dev_app`, which names its CLI token `dev-seed cli`
  and revokes the earlier one of that name, including one from `eachform dev --local`. Fine for a
  spike; DF-7's `console:setup` should name its own.

### As a customer (the point of dogfooding)

- **`ship` installed a feature whose panel can never show.** The first fixture requested no
  permission, so the runtime withheld its panel ("slot permission not granted": the slot declares
  `features.read`). `ship` succeeded without a word. The fix was to request the permission and
  install with `--grant features.read`. `ship` or `doctor` should warn when a feature's slots
  need permissions it does not request or the installation does not grant.
- `@eachform/react`'s default components render plain semantic HTML that ignores the Console's
  tokens (ADR-0042). DF-7 needs Console component adapters.
- With the runtime stopped, Playwright's `networkidle` on the feature page never settled within
  30 s, while the slot request itself answered 503 at once. Not investigated; waiting for the slot
  response instead worked.

### What the spike does not do

Resources, actions, records, pages, submit, the installation index, guards, Studio, audit of the
break-glass state and a migration for `eachform.feature_storage`. A panel that asks for any host
data is dropped, as the TS SDK drops a panel whose calls it cannot serve. The runtime config
accepts loopback `http` only.

## Recommended shape for DF-3

### `crates/server-sdk` (`eachform-server`): framework-neutral

```rust
let server = EachformServer::builder("console", "development")
    .runtime(RuntimeConfig { url, key_id, secret, timeout: Duration::from_millis(1000) })?
    .allowed_origins(["https://console.eachform.io"])
    .slot("feature.details.sidebar", Slot::new("1.0.0").context(schema).permissions(["features.read"]))
    .resource("features.get", Resource::new("1.0.0", input, output).handler(FeaturesGet))
    .storage(storage_adapter)          // DF-5
    .build()?;                         // validates everything once, like the TS constructor

// One entry point for every host route; the host supplies identity.
let response: http::Response<Bytes> = server.handle(request, &resolver).await;
```

- **`handle(http::Request<Bytes>, &impl ResolveContext<H>) -> http::Response<Bytes>`**, with the
  path _after_ the host's prefix (`slots`, `submit`, `pages`, `page-submit`, `studio/…`), the
  headers and the buffered body. It never errors: every failure is the TS SDK's problem body and
  status (`HostError` here). The check order is the one this spike copied from
  `browser-route.ts`.
- **`trait ResolveContext<H>`**: `async fn resolve(&self) -> Result<Option<Resolved<H>>, E>`,
  where `Resolved<H> { trusted: TrustedContext { tenant_id, actor: Actor { id, roles }, time_zone },
  host: H }`. The host's own `H` (here the `Member`) goes to resource and action handlers, never to
  the runtime. `None` is 401.
- **Injected effects, for conformance**: a `Transport` trait (`post(url, headers, body,
  max_bytes, deadline)`) with a default hyper implementation (`hyper` and `hyper-util` are
  already workspace dependencies with the `client` feature in the runtime), plus a `Clock` and a
  nonce/trace-id source. The DF-2 cases exclude nonce and time; injecting them makes the signed
  requests byte-comparable.
- **Reuse** `eachform_protocol` for signing, response MACs, `SlotRequest`/`SlotResolution`/
  `SlotResponse` types, `validate_value`, `decode`, `canonical_json` and limits. This spike's
  `console_runtime.rs` and `eachform_host.rs` are the first draft of the runtime client and the
  slot handler.
- **Root config needed** (request, not made here): `http = "=1.6.0"` and `bytes = "=1.12.2"` in
  `[workspace.dependencies]`. Both are already in `Cargo.lock` (via hyper and reqwest), so no new
  code enters the tree.

### What a Laravel Rust adapter in `apps/management` needs (DF-7)

1. A route: `route.post("/api/eachform/orgs/{org}/{*rest}", handler)
   .without_middleware::<PreventRequestForgery>()`, plus `LimitBody::bytes(16_384)`.
2. A request conversion: method, `request.headers()`, `request.content()` and the `rest`
   parameter into `http::Request<Bytes>`; the response back with
   `(status, body).into_response().with_headers(…)`.
3. A context resolver: `request.user::<User>()` and `web::member(&user, org)` → `TrustedContext`
   (organization UUID, user id, membership role) with the `Member` as `H`; a non-member is the
   uniform 404 before the SDK runs.
4. The SDK instance as a service (`app.singleton`, resolved in `booted` when the flag is on), and
   optionally a `Transport` over Laravel's HTTP client so `client::fake()` works in tests.
5. A storage adapter over the `feature_storage` connection (`db::query!(conn, …)`), once
   transactions on a named connection are confirmed.
6. `EachformProvider` once in the Inertia layout with the org's endpoint as a shared prop, and
   Console component adapters.
7. A migration that creates `eachform.feature_storage` with `postgresStorageSql`'s exact DDL, and
   a deployment step for the `eachform_storage` role and its grants.

## Root config requests

None was needed for DF-1. For later packages:

- DF-3: `http = "=1.6.0"` and `bytes = "=1.12.2"` in `[workspace.dependencies]` (both already in
  `Cargo.lock`).
- DF-7: a `console:dev` mise task that does what "Manual end-to-end run" above does by hand.
