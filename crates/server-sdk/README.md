# eachform-server

The Rust host SDK: what `@eachform/server` (`packages/server-sdk`) is for a TypeScript backend,
for a Rust one. The Console (`apps/management`) is its first host (ADR-0044). It is checked
against the same language-neutral conformance suite as the TS SDK
(`protocol/fixtures/host-sdk/`).

## Status (DF-8a)

| Covered                                                                                    |
| ------------------------------------------------------------------------------------------ |
| Registrations, `export_contract`, `export_catalog` (byte-equal to TS)                      |
| Slot route: same-origin checks, signed `resolve-slot`, resource panels                     |
| Records, collection and query panels; access classes; `now.today`                          |
| Bounded aggregates in query panels (scan cap 1,000, `truncated` when hit)                  |
| Submit and page-submit routes: field checks, compare-and-set, audit                        |
| Host actions: `action_with`, `invoke`, panel buttons, a form's `thenAction`, the allowlist |
| Action idempotency in feature storage, per-tenant quota, sweep; `on_audit` events          |
| Board moves and step sequences (journaled, resumable) on page forms                        |
| Pages route, `resolve_page`, `list_navigation`                                             |
| `resolve_region`, `resolve_navigation` (menu profiles, preview)                            |
| Feature storage: `StorageAdapter`, `MemoryStorage`, `PostgresStorage`                      |
| Guards: `evaluate_guard` (never errors, cancellable), `assert_allowed`                     |
| Guard fleet: per-member evaluation with receipts, readiness attestations (ADR-0021)        |
| Installation index and outage bypass, `runtime_health`, the warm-up probe                  |
| Studio relay (`studio(...)`): publishing, conversational authoring, turn events, preview   |

Not covered: `visible` callbacks on menu entries (entries filter by roles only). The value
functions (`values/*.json`) are `eachform_protocol::values`, checked in
`crates/protocol/tests/host_sdk_values.rs`.

## Use

```rust
use eachform_server::{EachformServer, RuntimeConfig, SlotOptions, TrustedContext, Actor};

let server = EachformServer::<MySession>::builder("console", "production")
    .permission("jobs.read", "Read jobs")
    .resource("jobs.get", jobs_get)          // ResourceOptions with your ResourceHandler
    .slot("job.details.sidebar", SlotOptions { /* version, description, context, resources */ ..Default::default() })
    .runtime(RuntimeConfig::new("http://127.0.0.1:8787", "console-1", secret_hex))
    .allowed_origins(["https://console.example.com"])
    .build()?;

// Mount on `{base_path}/*` (default `/api/eachform`) in any framework:
let response = server.handle(request, &resolver).await; // http::Request<Bytes> -> http::Response<Bytes>

// Inside the authoritative mutation, after your own checks, before commit:
let context = TrustedContext::new(tenant_id, Actor::new(user_id, roles));
server.assert_allowed("job.beforeComplete", &input, &context, Default::default()).await?;
```

### Records, pages, regions and menus

```rust
use eachform_server::storage::PostgresStorage;

let server = EachformServer::<MySession>::builder("console", "production")
    // ... registrations as above, with `SlotOptions::records`, `page_surface` and access classes
    .storage(Arc::new(PostgresStorage::new(pool.clone()))) // your sqlx::PgPool
    .on_submit_audit(|event: &eachform_server::protocol::SubmitAuditEvent| { log(event); Ok(()) })
    .build()?;

// Server-rendered routes (`resolved` is `None` when signed out):
let page = server.resolve_page(resolved.as_ref(), &PageLookup { surface: "console.page".into(), path: Some(segments), slug: None, page_context }).await?;
let region = server.resolve_region(resolved.as_ref(), "job.header", &context).await?;
let menu = server.resolve_navigation(resolved.as_ref(), Some("console.sidebar"), false).await?;
```

### Host actions

```rust
use eachform_server::{ActionCall, ActionHandler, ActionRunner, Authorization, Invocation};

struct AddNote;
impl ActionHandler<MySession> for AddNote {
    fn authorize<'a>(&'a self, call: &'a ActionCall<'a, MySession>) -> BoxFuture<'a, Result<Authorization, HostError>> {
        Box::pin(async move { Ok(if call.host.can_edit() { Authorization::Allow } else { Authorization::Deny }) })
    }
    fn run<'a>(&'a self, call: &'a ActionCall<'a, MySession>) -> BoxFuture<'a, Result<Value, HostError>> {
        // One transaction of your own; `call.idempotency_key` names this attempt.
        Box::pin(async move { Ok(json!({ "noteId": insert_note(call).await? })) })
    }
}

let server = EachformServer::<MySession>::builder("console", "production")
    .action_with("features.addNote", ActionOptions { /* version, input, output, permissions */ ..Default::default() },
                 ActionRunner::new(Arc::new(AddNote)).timeout_ms(5_000))
    .storage(storage)                                   // idempotency entries live here
    .on_audit(|event: &ActionAuditEvent| { log(event); Ok(()) })
    .build()?;

// From host code (panels call it from buttons, `thenAction` and action steps):
let output = server.invoke("features.addNote", &input, Invocation { context: &context, host: &session, idempotency_key: &key, trace_id: None }).await?;
```

An action runs at most once per (tenant, action, idempotency key): the claim, the output and an
`unknown` outcome (`run` may have committed, no result could be stored) are kept 24 h in feature
storage, under a per-tenant quota (`max_action_results_per_tenant`, default 100,000) swept on
claims and by `sweep_action_results`. Without `storage` or `on_audit` every call answers
`action_unavailable` (fail closed). Errors are `ActionError` with the TS problem codes
(`to_problem_details()`).

### Guards inside your own database transaction

`evaluate_guard` and `assert_allowed` take no lock that outlives a synchronous check, touch no
database and await only the runtime call, raced against the hook's deadline (at most 100 ms)
and the optional `Cancellation`. So they can run between the statements of the host's own
transaction: the transaction is held open for at most the deadline, and a runtime that is down
or slow yields a decision (`unavailable`, blocking), never a panic, a hang or a transport error.
The only `Err` of `assert_allowed` is `GuardBlocked`, the decision itself (422 denied, 503
unavailable). With any database client:

```rust
let mut tx = db.begin().await?;                         // your transaction
let job = load_job_for_update(&mut tx, job_id).await?;  // your own checks first
let input = json!({ "job": job.snapshot(), "evidence": evidence });
match server.assert_allowed("job.beforeComplete", &input, &context, GuardCall::default()).await {
    Ok(_) => {
        complete_job(&mut tx, job_id).await?;
        tx.commit().await?;                             // you commit, the SDK never does
    }
    Err(blocked) => {
        tx.rollback().await?;
        return Err(problem(blocked.code, if blocked.is_denied() { 422 } else { 503 }));
    }
}
```

`tests/conformance/transaction.rs` runs this shape on Postgres. Pass a `Cancellation` in
`GuardCall::cancel` to give up early (the decision is then `unavailable` / `cancelled`), and
`GuardCall::member` to evaluate on a guard fleet member, whose allowed decision carries a
`receipt` to store with the commit.

- **Storage** is one trait, `StorageAdapter` (`get`, an atomic compare-and-set `commit` of up to
  32 ops, a byte-ordered paged prefix `scan`). `MemoryStorage` is for tests and single-process
  hosts. `PostgresStorage` (default feature `postgres`) runs on the `sqlx::PgPool` you hand in, in
  the TS adapter's table (`"eachform"."feature_storage"`, `key text COLLATE "C"`, `value bytea`,
  `version bigint`; `with_location` for another schema or table). The SDK runs no DDL: put
  `postgres_storage_sql(schema, table)` in your migration; the role needs SELECT, INSERT, UPDATE
  and DELETE. A commit is one transaction, ops in key order (no deadlocks between commits); the
  first op that misses its expected version rolls it back. Keys (`eachform/v1/…`), record
  envelopes, counts, index entries and the schema registry are the TS SDK's, so either SDK reads
  what the other wrote.
- **Authorization callbacks** are traits with a blanket impl for closures:
  `SlotRecords::authorize` (`RecordAuthorizer`: one record, read or write),
  `AccessClassOptions::authorize` (`AccessAuthorizer`: an operation on an anchor) and
  `PageSurfaceOptions::authorize` (`PageAuthorizer`: navigate or open). A missing callback
  refuses; a callback that errors or overruns the resource timeout drops the panel.
- **Resolution results** are plain `Serialize` data for your templates: `PageResult`
  (`ok`/`not_found`/`unavailable`), `RegionResolution` (`default` with a reason, or `replaced`
  with the panel and the block order) and `NavigationMenu` (arranged items, `customized` or
  `default` with a reason). An unregistered surface, region or menu is a `ConfigError` (a host
  bug); anything tenant- or runtime-caused falls back to the host's default.

- **Identity stays with the host.** `ResolveContext<H>` turns the request into your session
  (`H`, which only your resource handlers see) and a `TrustedContext`. Nothing in a browser
  request names a tenant or actor. The time zone stays in the process.
- **Fail closed.** `evaluate_guard` never errors: a timeout (the hook's deadline, at most
  100 ms), a transport error, an unauthenticated or malformed answer are all `unavailable`, and
  only `is_allowed()` lets an operation proceed. Every runtime response is MAC-verified before
  it is parsed, then parsed strictly and validated.
- **Transport.** Plain `http` only to a loopback runtime unless `allow_insecure_remote`; `https`
  is TLS 1.3 with X25519MLKEM768 only (ADR-0010). The clock, ids and transport are injectable
  (`clock`, `ids`, `transport`).
- **Schemas** are JSON Schema 2020-12 values, compiled once at `build()`. Protocol schemas are
  available by name: `protocol_schema("job.beforeComplete@1.0.0.input")`.

### Studio

Studio is mounted on the same route, below `{base_path}/studio/`, with the browser-facing
behavior of the TS SDK's `createStudioHandlers` (held to the same `studio.json` conformance
cases). Authoring needs the engine process, `eachform authoring serve` (`packages/cli`), beside
the host:

```rust
let server = builder
    .studio(StudioOptions {
        allowed_origin: "https://console.example.com".into(),
        control_plane: StudioControlPlane { url, broker_token, ca_file: None },
        // From your own session, never from the browser; `can_draft` gates every drafting
        // request, `can_publish` every check of a saved draft and every publish, and either
        // one reading saved drafts.
        resolve_author: Arc::new(|request: &http::Request<Bytes>| Ok(author_of(request))),
        authoring: Some(StudioAuthoringOptions {
            engine: StudioEngine::new("http://127.0.0.1:8790", "relay-1", engine_secret_hex),
            features: None, // or the features Studio may change
            blank: true,    // new features from blank
        }),
        preview: true, // live read-only preview through this server's own surfaces
    })
    .build()?;

// A model turn streams Server-Sent Events: serve them as they happen.
let response = server.handle_streaming(request, &resolver).await; // body: EachformBody
```

`handle` works too, but buffers a turn's events until it ends. `studio_instance_for(&context)`
is the opaque id a host renders into its Studio page (`x-eachform-studio-instance`).

**Who holds what.** The relay keeps everything that needs authority: `resolve_author` (the
trusted context, `can_draft` and `can_publish`, on every request), the same-origin, CSRF and
instance checks, a fresh single-use control-plane session per call (the broker token never leaves
the host), the conversation's tenant check, the turn lease (renewed every 30 s), the
compare-and-set save (one rebase on `stale_draft`), the author's re-check on every request (below), and live
preview, which reads only authorable resources as the admin. The engine gets the checked
conversation, the admin's message and edits; it answers with a draft, a refusal or a build and
never sees a token, a record or preview data. Its contract and catalog digests must equal this
host's or authoring is reported unavailable (the bootstrap's `authoring` is `null`).

**Who may do what (D8, DF-8d).** Every Studio request re-checks the host's author before any
session; a refused one opens no session and calls no engine.

| Operation                                                                                                                                       | Needs                        | Refused with                |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- | --------------------------- |
| `GET capabilities`, `GET features`, offers' previews, `GET publications/{id}`, renaming                                                         | an author                    | `studio_author_required`    |
| `GET authoring/conversations` (saved drafts waiting to be published), `GET …/{id}`, `GET drafts/{id}`, `POST …/{id}/preview` of the saved draft | `can_draft` or `can_publish` | `studio_publisher_required` |
| `POST authoring/conversations`, `POST …/turns`, turn status, events and stop, `POST …/ops`, `POST drafts`, `POST …/preview` of a running turn   | `can_draft`                  | `studio_drafter_required`   |
| `POST …/{id}/candidates` (checking a saved draft for publishing; its build session too), publication, rollback, turn off/on                     | `can_publish`                | `studio_publisher_required` |

A check names the draft version the browser saw (`{ draftVersion }`): unless the conversation's
saved draft is that version, the relay refuses 409 `stale_draft` (or `no_draft` without one)
before the engine or a build session, so a publisher never publishes something they did not see.
The engine and the control plane check it again.

**The engine API (v1).** Loopback HTTP; every request but `GET /v1/health` is signed with the
runtime's HMAC scheme under `EACHFORM_AUTHORING_KEYS` and every answer is MAC'd and checked.
`GET /v1/describe` (`{protocol: 1, pins, places}`); `POST /v1/view`, `/v1/edit`, `/v1/rebase`,
`/v1/candidate`; `POST /v1/turns` starts a model turn, `POST /v1/turns/{id}/events`
(`{after, waitMs}`) long-polls its events and result, `POST /v1/turns/{id}/stop` stops it. A
turn runs at most 180 s in the engine; the relay saves.

A turn outlives its request: it runs in a task the relay spawns, and each of its control-plane
calls resolves the author again from a copy of the request (URI, headers and extensions; no body).
An adapter that learns the caller from something the SDK does not see, such as a path segment it
strips, passes it as a request extension.

## Tests

```sh
cargo test -p eachform-server                       # unit tests and the conformance suite
cargo test -p eachform-server --features serde_json/arbitrary_precision,serde_json/preserve_order
mise exec -- cargo test -p eachform-server          # also on Postgres (needs mise run infra:up)
```

`tests/conformance/` is the Rust runner of `protocol/fixtures/host-sdk/`: it builds a server per
case from `registrations/*.json`, answers from a scripted loopback runtime and compares requests
(byte for byte against the signature vector), responses, decisions, results, the store after the
call and the submit audit events. It fails when the folder holds a case file or call kind it
does not run, and lists the `values/` files (run by `crates/protocol`). The Studio cases run
against a scripted control plane and a scripted engine that speaks the engine API, signed.

`tests/studio_engine.rs` starts a real `eachform authoring serve` (from the CLI source, with the
scripted model adapter) on this crate's own exported contract and catalog and takes a new
feature from blank to a saved draft through `handle_streaming` against a fake control plane. It
needs `node` and the workspace's `pnpm install`; without `node` on `PATH` it prints `skipped: …`.

The Postgres tests (`tests/storage_adapters.rs`, the adapter contract;
`store_cases_on_postgres` in the runner, every case with a `store` on `PostgresStorage`; and
`transaction.rs`, guards between a transaction's statements) use
`STORAGE_TEST_DATABASE_URL`, else `RUNTIME_DATABASE_URL` (set by mise for `infra:up`), in a
scratch schema they drop. With neither, or no database answering within 5 s, they print
`skipped: …` and pass.

## Differences from the TS SDK

- Options are plain data plus a `ResourceHandler` trait; there is no `authorized()` grant value
  (`authorize` returns `Authorization::Allow`/`Deny`). No Zod, so no `catalog.meaning_unknown`
  diagnostics. Registration errors surface from `build()`, not from each call.
- The warm-up probe is off by default (`warm_up(true)` starts it at `build()` on the current
  Tokio runtime), and guards never wait for a pending one: TS guards wait for it, at most
  1 s, before their deadline starts. No background index refresh unless you call
  `spawn_installation_index_refresh()`.
- `ActionHandler` takes and returns `serde_json::Value` (input validated against the
  registered schema before `authorize`, output after `run`); TS handlers are typed by Zod.
- An action's `run` that overruns its timeout is dropped (cancelled at its next `.await`) and
  recorded `unknown`; a TS promise keeps running in the background. Make `run`'s effect one
  atomic commit either way.
- `GuardCall::cancel` takes a `Cancellation` where TS takes an `AbortSignal`.
- Catalog diagnostic texts are the TS SDK's word for word (they are part of the catalog bytes).
- Authorization callbacks return `Authorization`; there is no denial reason text (the TS
  `{ allowed: false, said }`). A missing `authorize` refuses, as in TS.
- Collection schema errors name the first `jsonschema` error, which may be a different field
  than Ajv's first error when several fields are wrong (the cases have one each).
- A record body's member order is serde_json's (sorted unless `preserve_order`), not JavaScript
  insertion order; the envelope's own members are in the TS order. JSON object order carries
  no meaning and each SDK decodes the other's bytes.
- Menu entries filter by `roles` only (no `visible` callback).
- Studio: the engine is a separate process reached over signed HTTP (TS: a `StudioAuthoring`
  object in process), its turn events read by long poll. The relay checks the engine's pins
  against this host's own digests and turns authoring off on a mismatch or when the engine does
  not answer (TS trusts the object it was given). A turn without a `turnId` gets one the relay
  makes up for the engine. Live preview is `preview: bool` over this server's own pipeline (TS:
  any `StudioPreview`). `handle` buffers a streamed turn; use `handle_streaming`.
