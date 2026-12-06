# eachform-server

The Rust host SDK: what `@eachform/server` (`packages/server-sdk`) is for a TypeScript backend,
for a Rust one. The Console (`apps/management`) is its first host (ADR-0044). It is checked
against the same language-neutral conformance suite as the TS SDK
(`protocol/fixtures/host-sdk/`).

## Status (DF-5)

| Covered                                                                | Not yet (DF-6)                                             |
| ---------------------------------------------------------------------- | ---------------------------------------------------------- |
| Registrations, `export_contract`, `export_catalog` (byte-equal to TS)  | Host actions: buttons, a form's `thenAction`, action `run` |
| Slot route: same-origin checks, signed `resolve-slot`, resource panels | Board moves and step sequences on page forms               |
| Records, collection and query panels; access classes; `now.today`      | Aggregates in query panels                                 |
| Submit and page-submit routes: field checks, compare-and-set, audit    | Guard fleet, warm-up probe                                 |
| Pages route, `resolve_page`, `list_navigation`                         | `visible` callbacks on menu entries (roles only)           |
| `resolve_region`, `resolve_navigation` (menu profiles, preview)        |                                                            |
| Feature storage: `StorageAdapter`, `MemoryStorage`, `PostgresStorage`  |                                                            |
| Guards: `evaluate_guard` (never errors), `assert_allowed`              |                                                            |
| Installation index and outage bypass, `runtime_health`                 |                                                            |

Panels that need what is not here yet are dropped (fail closed) with a drop reason, never
rendered half-resolved; a submit that would run a host action is refused `unavailable` before
anything is written. The value functions (`values/*.json`) are `eachform_protocol::values`,
checked in `crates/protocol/tests/host_sdk_values.rs`.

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
does not run, and lists the `values/` files (run by `crates/protocol`).

The Postgres tests (`tests/storage_adapters.rs`, the adapter contract; and
`store_cases_on_postgres` in the runner, every case with a `store` on `PostgresStorage`) use
`STORAGE_TEST_DATABASE_URL`, else `RUNTIME_DATABASE_URL` (set by mise for `infra:up`), in a
scratch schema they drop. With neither, or no database answering within 5 s, they print
`skipped: …` and pass.

## Differences from the TS SDK

- Options are plain data plus a `ResourceHandler` trait; there is no `authorized()` grant value
  (`authorize` returns `Authorization::Allow`/`Deny`). No Zod, so no `catalog.meaning_unknown`
  diagnostics. Registration errors surface from `build()`, not from each call.
- No warm-up probe at construction and no background index refresh unless you call
  `spawn_installation_index_refresh()`.
- Catalog diagnostic texts are the TS SDK's word for word (they are part of the catalog bytes).
- Authorization callbacks return `Authorization`; there is no denial reason text (the TS
  `{ allowed: false, said }`). A missing `authorize` refuses, as in TS.
- Collection schema errors name the first `jsonschema` error, which may be a different field
  than Ajv's first error when several fields are wrong (the cases have one each).
- A record body's member order is serde_json's (sorted unless `preserve_order`), not JavaScript
  insertion order; the envelope's own members are in the TS order. JSON object order carries
  no meaning and each SDK decodes the other's bytes.
- Menu entries filter by `roles` only (no `visible` callback). Submit and page-submit refuse
  buttons, `thenAction`, board moves and step sequences with `unavailable` (DF-6).
