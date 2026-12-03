# WP-P2R: Phase 2 security review

Independent, adversarial review of Phase 2: feature storage, host actions, the submit route,
record data sources and the extended UI renderer. Reviewed revision: `main` at `0c0768d`
("build(e2e): always build the runtime binary for the e2e suite"). Conclusions come from the code
and from attacks run against it. Comments, READMEs and the ADRs were read as requirements, not as
evidence.

**Summary.** Tenant isolation in storage held. Keys are built only from trusted values, every
segment is validated and escaped injectively, and the feature store rejects any scan result
outside its prefix. No browser-controlled value reached a key, a collection, a feature id or a
record id that the runtime had not resolved. Every attack aimed at another tenant failed. The
submit route takes identity only from the session and structure only from the authenticated
resolution. Idempotency was correctly scoped to tenant, actor and input, and a replay is
authorized again before anything is returned. The React renderer only ever showed stored and
submitted values as text.

The problems are elsewhere:

- **Availability across tenants (finding 1).** A feature's storage declaration can carry any
  ECMAScript `pattern`. The SDK compiles it with V8's backtracking `RegExp` and runs it on the
  host's event loop against submitted values. This happens before the render gate. One request
  from any signed-in user of a tenant that has the feature installed can stall the whole host
  process: 27 characters blocked the loop for 3.6 s, and the form allows 200.
- **Authorization model (finding 2).** Record reads and writes have no per-actor authorization of
  their own. A panel is gated only if its author added a resource whose `authorize` covers the
  record id. A record-only panel lets every user of the tenant read and overwrite the record for
  any slot value they name. Collection "grants" are the feature's own declaration. Spec §4.5 asks
  for grants intersected with actor privileges and says "a feature cannot authorize itself".
- **Idempotency (findings 3 to 5).** Three gaps:
  - A result that could not be stored leaves a lease that expires, after which the same key runs
    the action again.
  - Entries are never deleted.
  - The submit route's "transport retry" detection is not bound to the idempotency key, so a
    second, distinct attempt runs the action again.

## 1. Scope

| Area         | Files                                                                                                                                                                                                               |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Storage      | `packages/server-sdk/src/storage/` (`keys.ts`, `adapter.ts`, `feature-store.ts`, `record.ts`, `memory.ts`, `postgres.ts`, `redis.ts`, `sqlite.ts`, `conformance.ts`), `src/idempotency.ts`                          |
| Actions      | `packages/server-sdk/src/actions.ts`, `authorized.ts`, `registry.ts`, `server.ts` (registration, `invoke`, wiring)                                                                                                  |
| Routes       | `packages/server-sdk/src/browser-route.ts`, `slot-handler.ts`, `panels.ts`, `submit-handler.ts`                                                                                                                     |
| Runtime      | `crates/runtime/src/installations/mod.rs` (Phase 2 loading, `check_references`, digest pins), `crates/runtime/src/api/handlers.rs` (`resolve_slot`, `panel_for`, id substitution)                                   |
| Protocol     | `crates/protocol/src/{semantic,compat}.rs`, `packages/protocol/src/{semantic,compat}.ts`, `protocol/schemas/{feature-storage,ui-tree,slot-resolution,submit-request,submit-problem,action-audit-event}.schema.json` |
| React SDK    | `packages/react-sdk/src/` (`client.ts`, `forms.tsx`, `feature-slot.tsx`, `render.tsx`, `components.tsx`, `validate.ts`)                                                                                             |
| Test support | `@adaptive/server/testing` (fake runtime, `describeStorageAdapter`), only as it affects confidence in the tests                                                                                                     |
| Requirements | spec §4.5, §5.4, §5.5, §8, §11, §12; ADR-0006, ADR-0010, ADR-0011; `docs/phase1/boundary-review.md` (protections that must still hold)                                                                              |
| Out of scope | Sandbox internals, management app, guest SDK; live Postgres and Redis behaviour (the adapters were read, and collation and ordering risks were simulated in memory rather than run against a server)                |

## 2. Method

- Read every file in scope. For each path, listed which values it gets from the browser, from the
  runtime's resolution, from the session and from the feature declaration, and where each value
  ends up: storage keys, schema validation, host `authorize`/`run`, audit events and the DOM.
- Attacked the SDK through its public routes (`handleSubmitRequest`, `handleSlotRequest`) with the
  Phase 2 fixture (`test-phase2.ts`). The fake runtime stood in for the real one, and for a forged
  or compromised one. The attacks tried:
  - forged `formId`/`buttonId`/`feature`/`panelId`/`expectedVersion`/values;
  - type confusion between fields and schema;
  - `data`/`collection`/`recordId` smuggled into the body;
  - cross-tenant and cross-actor idempotency key reuse;
  - revoked authorization on replay;
  - lease expiry after a storage blip;
  - concurrent double submits;
  - hostile collection declarations (patterns, huge versions);
  - forged feature ids;
  - cursors pointing elsewhere;
  - an adapter that returns keys outside the scan, as a non-`C` collation would;
  - concurrent creates against `maxRecordsPerTenant`.
- Attacked the runtime through signed `resolve-slot` calls with edited Phase 2 bundles: record id
  injection through the slot context (separators, dots, percent escapes, Unicode confusables,
  overlong ids), bindings to missing members, record-only panels, and tenants without grants.
- Rendered hostile stored values, 409 bodies and cross-feature refresh answers in the React SDK.
- Re-read the existing Phase 2 tests (`submit-handler.test.ts`, `records-slot.test.ts`,
  `actions.test.ts`, `feature-store.test.ts`, `keys.test.ts`, `phase2_bundles.rs`,
  `forms.test.tsx`) so as not to duplicate them. Properties they already pin are cited below.

Proofs of concept follow the WP-B-R and WP-P1R convention:

- `packages/server-sdk/src/review-phase2.test.ts`: `it.skip('WP-P2R finding N: …')` tests
  **assert the property the review expected, so they fail on this revision**. Switch to `it` to
  reproduce them. The enabled tests in that file pin properties that held, and they run in
  `mise run check`.
- `crates/runtime/tests/review_phase2_records.rs`: `#[ignore = "WP-P2R finding 2: …"]`, reproduced
  with `cargo nextest run -p adaptive-runtime --test review_phase2_records --run-ignored only`. The
  enabled tests run in `mise run check`.
- `packages/react-sdk/src/review-phase2.test.tsx`: properties that held, all enabled.

All eight finding PoCs were run on the review machine and fail as described. The quoted failure
output comes from those runs.

## 3. Findings

Severity is the impact when the stated precondition holds. **Demonstrated** means a PoC on this
branch reproduces it. **Derived** means it was read from the code and not run.

| ID  | Severity | Affected code                                                                                                                                                                                                                                                      | Attack (precondition)                                                                                                                                                                                                                                                                   | Impact                                                                                                                                                                                                                                                                                                                                                                                                          | PoC                                                                                                                                                                     | Status                                                  | Suggested fix                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | High     | `packages/server-sdk/src/schema.ts:115,182` (Ajv's default `RegExp`), `storage/feature-store.ts:594`, `submit-handler.ts:389` (before the gate at `:396`); `protocol/schemas/feature-storage.schema.json` (`stringField.pattern`, "compiled only by the host SDK") | A feature declares a string property with a catastrophic pattern such as `^(a+)+$`. The precondition is a careless or malicious feature author (spec §11 threat model). Then any signed-in user of an installing tenant submits `a…a!`, also for a job they may not see                 | The host's Node event loop is blocked for the duration of the match, and every request of every tenant stalls. 27 characters took 3.6 s, and each extra character roughly doubles that. Fields allow up to 200 characters (the protocol allows 500), which is effectively unbounded. A user can repeat it at will                                                                                               | `review-phase2.test.ts` finding 1: "expected 3591.365333 to be less than 100" (event loop lag)                                                                          | Demonstrated                                            | Do not run feature-supplied regexes on a backtracking engine. Compile record schemas with a linear-time engine (Ajv `code.regExp` with RE2/`re2-wasm`), or drop `pattern` from the record schema subset. Also refuse patterns at load in the runtime, with the Rust `regex` crate, which is linear, and with a nested-quantifier lint. Run value validation after the render gate (finding 7)              |
| 2   | Medium   | `packages/server-sdk/src/panels.ts:250-263` (record store opened with no actor check), `submit-handler.ts:381-415`; `crates/runtime/src/installations/mod.rs:230` (`collection_granted` = "declared"), `api/handlers.rs:496-528`                                   | A feature ships a panel whose record source and `saveRecord` are keyed by `slot.jobId`, with no resource whose `authorize` covers that id. This is valid today, and the runtime loads and serves it. A colleague in the same tenant then names any `jobId`                              | The colleague reads the record of a job the host would never show them and overwrites it with `expectedVersion` taken from that read. They can also create up to `maxRecordsPerTenant` × `maxRecordBytes` of data (the author chooses up to 10⁶ × 64 KiB per collection per tenant) under arbitrary ids. `data.*` values from such records feed button inputs                                                   | `review-phase2.test.ts` finding 2 (secret record body served to another actor); `review_phase2_records.rs` `wp_p2r_finding_2_…` (record-only panel loads and is served) | Demonstrated                                            | Make record access host-authorized. Either require every record source's id to be the input of an authorizing resource in the same panel (refuse otherwise at load and in the protocol semantic check), or add a host hook per slot or collection (`authorizeRecord({ actor, feature, collection, id })`) checked before reads and writes. Make collection grants explicit installation grants (spec §4.5) |
| 3   | Medium   | `packages/server-sdk/src/actions.ts:462-478` (result not stored: logged, pending entry left), `idempotency.ts:113-114` (an expired entry is taken over)                                                                                                            | `run` commits its effect, then storing the result fails: a storage blip, or an output whose entry exceeds the adapter's 128 KiB value limit. After `timeoutMs` + 60 s, a retry with the same key arrives (host code that stores its key "per logical operation", or a replayed request) | The action runs a second time under the same idempotency key, which breaks the at-most-once promise of spec §4.5 and `actions.ts`. The host effect, such as an approval request or a payment, happens twice                                                                                                                                                                                                     | `review-phase2.test.ts` finding 3: `runRecord` "called 1 times, but got 2 times"                                                                                        | Demonstrated (storage blip); derived (oversized output) | Never let an entry whose `run` may have committed fall back to "absent". Mark it `unknown`, and keep refusing it (`action_in_progress`/`action_outcome_unknown`) for the full TTL. Retry `complete` a few times, cap and validate the output size before `run` returns, and alert on `result_not_stored`                                                                                                   |
| 4   | Low      | `packages/server-sdk/src/idempotency.ts:105-126` (expired entries are overwritten only when the same key returns), `actions.ts:34`                                                                                                                                 | Any user presses buttons or submits forms with fresh keys (every attempt is new), or a host integration invokes actions                                                                                                                                                                 | One permanent `_sys/actions/<action>/<key>` entry per successful call, never deleted and not counted against any quota. Storage grows without bound, including the stored outputs                                                                                                                                                                                                                               | `review-phase2.test.ts` finding 4: "expected 21 to be less than or equal to 1"                                                                                          | Demonstrated                                            | Expire entries: a TTL index or column in Postgres, `EXPIRE` per entry in Redis (or a sorted-set sweeper), and a periodic sweep for SQLite. Or add a `deleteExpired(prefix, now)` to the adapter contract and its conformance suite. Add a per-tenant quota                                                                                                                                                 |
| 5   | Low      | `packages/server-sdk/src/submit-handler.ts:330-342,418-427` (`sameWrite`)                                                                                                                                                                                          | The same actor sends two distinct attempts (different idempotency keys) with the same values against the same `expectedVersion`. This happens with two tabs, a client without the in-flight guard, or a script                                                                          | The second attempt is treated as a transport retry. It gets 200 instead of 409, and the form's `thenAction` runs again under the new key. Lost-update detection is bypassed for the actor's own concurrent attempts, and the host action is duplicated                                                                                                                                                          | `review-phase2.test.ts` finding 5: "expected 200 to be 409"                                                                                                             | Demonstrated                                            | Bind the replay decision to the attempt. Store the idempotency key, or a hash of it, in the record envelope (`updatedByAttempt`), and accept a conflict as "already done" only for the same key                                                                                                                                                                                                            |
| 6   | Low      | `packages/server-sdk/src/panels.ts:255-258` (feature id and collection declarations come only from the resolution), `storage/feature-store.ts:357-414` (`#register` persists them environment-wide)                                                                | A forged or compromised runtime answer. The preconditions are the response MAC key, a runtime sandbox escape, or the trust boundary of WP-P1R finding 2. Such an answer names another feature id, or a collection at version 2⁵³−1                                                      | It reads and writes another feature's records in the session tenant, which the slot allowlist does not cover (it covers only resources and actions). It also permanently poisons the environment-wide schema registry: every later legitimate version is `version_decreased`, and the feature's panels are dropped for every tenant until an operator edits storage                                             | `review-phase2.test.ts` finding 6 (two tests: another feature's secret served; the v2 panel dropped)                                                                    | Demonstrated (forged resolution)                        | Defense in depth: let the host allowlist features (or collections) per slot as it does resources and actions. Accept a registry `latest` only from a signed source (Phase 3 snapshots), or cap a version jump. Make registry recovery an explicit, audited operator action                                                                                                                                 |
| 7   | Low      | `packages/server-sdk/src/submit-handler.ts:378-396` (`checkValues` and schema validation before `rendersNow`)                                                                                                                                                      | A user who may not see the panel for a slot value (the host resource's `authorize` refuses) submits values                                                                                                                                                                              | The full value and schema validation runs before the authorization gate, which is what makes finding 1 reachable for unauthorized users. The 422 versus 404 difference also tells them that the feature's form is resolved for that slot value, and it lets them probe the record schema                                                                                                                        | `review-phase2.test.ts` finding 1 (answer 422, not 404)                                                                                                                 | Demonstrated                                            | Run `rendersNow` first. Then check values, then validate against the schema. Answer 404 for every refusal before the gate                                                                                                                                                                                                                                                                                  |
| 8   | Info     | `packages/server-sdk/src/submit-handler.ts:429-437` (`adaptive.submit.record_written`), `actions.ts:136-180`                                                                                                                                                       | —                                                                                                                                                                                                                                                                                       | Record writes are not audited. A form without `thenAction` leaves only `updatedBy` (last writer), and an info log with no tenant or actor id. Route-level refusals (404 render gate, 422, 409) produce no audit event either. Spec §5.4 asks for "actor context" and §11 for audit                                                                                                                              | —                                                                                                                                                                       | Derived                                                 | Emit an audit event (a `record-audit-event`, or the action audit event with a `record` trigger) for every record write and for refused submits                                                                                                                                                                                                                                                             |
| 9   | Info     | `packages/server-sdk/src/storage/redis.ts:19-23,160` (three keys, one hash slot), `:80,97` (Lua `tostring` versions); `storage/sqlite.ts:103,131` (synchronous `busy_timeout`)                                                                                     | —                                                                                                                                                                                                                                                                                       | Redis stores every tenant in one hash, one version hash and one sorted set in a single cluster slot. That makes one hot key and one CPU, so a noisy tenant slows every tenant, with no cluster scale-out. Lua formats versions ≥ 10¹⁴ as `1e+14`, after which every update of that key conflicts forever. SQLite's `busy_timeout` blocks the Node event loop for up to 5 s under multi-process write contention | —                                                                                                                                                                       | Derived                                                 | Redis: shard by tenant with `{<tenant>}` hash tags, and compare versions numerically in Lua. SQLite: document it as single-process, or use a short busy timeout with an async retry                                                                                                                                                                                                                        |

### 3.1 Finding 1 in detail

`compileSchema` (`schema.ts`) compiles every record schema with one shared `Ajv2020` instance and
its default regular expression engine, `new RegExp(pattern, 'u')`. The `feature-storage` schema
allows a `pattern` on string fields, and `protocol/README.md` says it is "compiled only by the host
SDK". Neither the runtime nor the protocol checks it. On the submit route the order of checks is:

1. `checkValues`. A text field is limited to its `maxLength` (default 500).
2. `store.collection(...).validate(values)`, which runs Ajv, including `pattern`.
3. `rendersNow`.

The regex therefore runs for any signed-in user whose request carries a valid slot context, before
any host `authorize`. The PoC sets the host to refuse the job (`authorizeJob → false`). It submits
`'a'.repeat(27) + '!'` against `^(a+)+$`, and measures a 3.6 s event loop stall (`setTimeout(0)`
lag) and a 422 answer. A 40-character value would take hours.

### 3.2 Finding 2 in detail

Record reads and writes go through `StorageService.featureStore(context, { id: panel.feature,
storage: panel.collections })`. The context is the trusted tenant and actor, and the feature,
collections and record id come from the authenticated resolution. Nothing asks the host whether
**this actor** may read or write **this record**. The only per-actor check on the path is the
render gate (`rendersNow`), and it runs only the panel's resources.

When the feature author includes a resource keyed by the same slot value, as the reference panel
does (`jobs.get` with `slot.jobId`), the host's `authorize` gates the record. That safety is a
property of the feature, not of the platform. The runtime loads a record-only panel (PoC). It also
loads a panel whose resource and record use different slot members, and one whose record id is a
literal. The SDK then serves the record for any `jobId` the user names, and saves it on submit. The
fixture slot context is the host's `JobRef`, "a hint; the host re-resolves the job". For records,
nothing re-resolves it.

Collection grants are implicit: `Installation::collection_granted` returns true for every declared
collection. Spec §4.5 asks for explicit grants intersected with actor privileges, and says "a
feature cannot authorize itself".

**Status after the fixes (2026-12-03).** The rows above record what the review found. All nine
findings were fixed in H6 (`a28c925`), with the reference app wired in `df9d834`. Every WP-P2R
proof of concept now runs as a regression test.

- **1 (High):** no regex keywords in record schemas. The runtime refuses such bundles and the SDK
  checks again.
- **7:** the render gate runs before value validation.
- **2:** host `records.authorize` per slot, deny by default (ADR-0012). Collections must be granted
  explicitly per installation.
- **3:** the terminal `unknown` idempotency state.
- **4:** expiry, sweeps and a per-tenant quota for idempotency entries.
- **5:** the replay shortcut is bound to the idempotency key.
- **6:** a per-tenant schema registry, recorded on writes only.
- **8:** `submit-audit-event` via `onSubmitAudit`.
- **9:** Redis `shardByTenant`, integer Lua versions, and SQLite busy waits kept off the event loop.

**Residual risks:**

- Feature data is user-controlled for anyone `authorize` allows.
- The record write and the host action are not atomic.
- Host schemas may still contain backtracking patterns.
- A forged runtime answer that a user then writes under can still lock one tenant's collection
  until an operator steps in. Phase 3's signed snapshots address this.

## 4. Answers to the review questions

1. **Cross-tenant and cross-feature isolation in storage: held.** Keys are
   `adaptive/v1/<app>/<env>/<tenant>/<feature>/<collection>/{r,i,m}/…`, and each segment is
   checked against its pattern, then percent-escaped. Every byte outside `[A-Za-z0-9_.-]` is
   escaped, including `%` and `/`, so the encoding is injective and ASCII-only. No tenant prefix is
   a prefix of another's: 2000 generated ids plus hand-picked separator cases, and `%` is not a
   tenant character. Feature and collection prefixes cannot overlap. Index values are type-tagged
   (`s.`, `h.`, `n.`, `b.`) and never normalised, so NFC and NFD are different values and case is
   kept. Strings over 128 escaped bytes are indexed by SHA-256, and `findBy` re-checks the stored
   value, so a collision cannot return a wrong record. A cursor is a base64url record id that must
   round-trip, and it cannot leave the collection prefix.

   The Postgres (`COLLATE "C"`) and SQLite (`BINARY`) range scans, and Redis `ZRANGE BYLEX`, all
   compare bytes, and every SQL value is a parameter. Neither SQL adapter verifies the collation of
   a table that already exists (`CREATE TABLE IF NOT EXISTS`). The feature store's `#idFromKey`
   still turns any out-of-prefix scan result into `corrupt_record`, so a misconfigured table fails
   closed (simulated in memory, not run against Postgres). Redis keeps everything in one hash slot
   by design, so there is no cross-slot exposure, but see finding 9.

2. **The submit route: held, except findings 2, 5 and 7.** Tenant and actor come from the session.
   The tree, collection, record id, form, button and action come from a fresh, MAC-verified and
   protocol-validated resolution. The browser can only name things:
   - `tenantId`, `recordId`, `collection`, `tree` or `data` in the body are a 400;
   - an unknown or misnamed `formId`/`buttonId`/`feature`/`panelId` is a 404;
   - a value for a field the form lacks, a type that does not fit the field or the schema, a select
     value outside its options, or a number out of bounds is a 400 or 422 with nothing written;
   - `form.*` maps only form fields (the protocol refuses other `form.*` bindings);
   - `data.*` comes only from the SDK's own render of the panel.

   The order is render gate, then action `authorize`, then write, then `run`. A refused action
   leaves nothing behind (`submit-handler.test.ts`). `expectedVersion` is checked by
   compare-and-set in every adapter and cannot widen access: it is the version the user was shown.
   The TOCTOU window between gate, `authorize` and write is a few milliseconds, within the host's
   own authorization.

3. **Actions and idempotency: scoping held; findings 3, 4 and 5.** An entry is keyed by (app, env,
   tenant, action, key) and stores the actor and the input digest. The same key from another actor
   is `idempotency_conflict`, never a replay, and another tenant gets another entry. A replay runs
   input validation and `authorize` again first, so revoking a user's access stops replays. Keys
   are 128 CSPRNG bits per attempt, reused only for the automatic 502, 503 or 504 retry. Refused,
   failed and replayed calls are audited, with a SHA-256 of the input and never the input. Audit
   fields are ids from the session or the validated resolution. The host's `onAudit` must still
   escape them, and host-code callers pass unvalidated actor ids. Record writes are not audited
   (finding 8).
4. **Record sources.** The runtime substitutes ids only from literals and `slot.*` members, and
   accepts only `^[A-Za-z0-9_-]{1,64}$`. Separators, dots, `%2F`, Unicode confusables, overlong
   values, and `null` or missing members withhold the panel (`review_phase2_records.rs`).
   `saveRecord` must be one of the tree's record sources (both protocol implementations), so a form
   writes exactly the record the gate just read. There is no 404 versus 422 oracle about records:
   refusals before the gate do not depend on the record. They do reveal that the form exists
   (finding 7). Record reads run in parallel with resource `authorize`, so a record is read but
   discarded when the gate refuses; no timing difference was found to exploit. Panels on one slot
   are separate data keys in separate panels, and nothing mixes. The open issue is authorization
   (finding 2).
5. **Fail-open and denial of service.** No fail-open path was found. Storage outages, slow reads
   (per-call deadline), corrupt records and incompatible schemas drop the panel, or answer
   503/500 without writing. A missing `onAudit` or storage refuses actions. The DoS paths are
   finding 1 (event loop), finding 2 (record fill, per tenant), finding 4 (idempotency growth) and
   finding 9 (adapter hot spots). The tenant record count (CAS on the meta key, bounded retries,
   then `busy`) holds under 20 concurrent creates. Pages are at most 50 records, indexes at most 4,
   commits at most 32 ops, and at most 16 collections per feature. Each submit costs one signed
   runtime call and up to two panel renders, so WP-P1R findings 3 to 5 (runtime starvation, nonce
   cache) apply to it as they do to the slot route.
6. **Compatibility and rollback.** A revision cannot reach another feature's collections: keys
   carry the feature id from the resolution, and the runtime only serves a feature's own declared
   collections. `checkCollectionCompatibility` compares canonical property schemas, `required`,
   indexes and `maxRecordBytes`. The record schema is closed (`additionalProperties: false`), so
   records written under a newer version stay readable after a rollback, and an index on a new
   property needs no backfill. `maxRecordsPerTenant` may grow freely, which is a quota decision the
   feature author makes alone (see finding 2). The registry is environment-wide and
   first-writer-wins, so a forged resolution can lock out later versions (finding 6).
7. **React SDK: held.** Record bodies, 409 `current` values, problem details and labels render only
   as text children or input values. No `img`, `script`, `a`, `href` or event handler appears
   (`review-phase2.test.tsx`, `forms.test.tsx`). A submit answer for another feature or panel is
   refused and the slot reloads. A submit in one panel names and refreshes only that panel. Each
   attempt has its own key.

## 5. Properties that held (pinned by enabled tests)

| Property                                                                                                                                  | Test                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Tenant prefixes are injective and never prefixes of one another; `%` is not a tenant character                                            | `review-phase2.test.ts` "no tenant prefix is a prefix of another tenant's"                                                               |
| Feature and collection record prefixes never overlap                                                                                      | `review-phase2.test.ts` "collection keys of different features…"                                                                         |
| Index values are type-tagged and not normalised                                                                                           | `review-phase2.test.ts` "index values are tagged by type…"                                                                               |
| An adapter returning keys outside the scan fails closed (`corrupt_record`), without leaking                                               | `review-phase2.test.ts` "an adapter that returns keys outside the scan…"                                                                 |
| `maxRecordsPerTenant` holds under concurrency, per tenant                                                                                 | `review-phase2.test.ts` "concurrent creates never exceed…"                                                                               |
| Cursors cannot move a page into another tenant                                                                                            | `review-phase2.test.ts` "a cursor is only a record id…"                                                                                  |
| Submits for another tenant's record touch only the session tenant's key                                                                   | `review-phase2.test.ts` "a submit for another tenant's record…"; `submit-handler.test.ts` "takes tenant and actor from the session only" |
| Field and schema type confusion, extra fields and out-of-bound values are refused before `authorize` and any write                        | `review-phase2.test.ts` "refuses %s without writing…"                                                                                    |
| `form.*`/`data.*` action inputs come only from form fields and the server's resolution                                                    | `review-phase2.test.ts` "only form fields reach `form.*`…", "`data.*` inputs come from…"                                                 |
| A panel that does not render for the user writes and runs nothing (when it has a gating resource)                                         | `review-phase2.test.ts` "a panel that no longer renders…"                                                                                |
| Idempotency: per actor (conflict, no foreign replay), per tenant, re-authorized on replay, refusals audited without input                 | `review-phase2.test.ts` "held: idempotency is per tenant and actor…"                                                                     |
| Phase 1 browser protections on the submit route (CSRF header, `Sec-Fetch-Site`, `Origin` allowlist, JSON, 16 KiB, 401 before lookup, MAC) | `submit-handler.test.ts` "same-origin protections", "fails closed when the runtime answer is not authentic"                              |
| Runtime record ids come only from the slot context and match the record id pattern; missing members withhold the panel                    | `review_phase2_records.rs`                                                                                                               |
| Tenants without the installation or grants get no record reads                                                                            | `review_phase2_records.rs`; `phase2_bundles.rs`                                                                                          |
| React: stored values are text; foreign refresh answers are refused; keys are per attempt                                                  | `review-phase2.test.tsx`                                                                                                                 |

## 6. Residual risks

- **No database-level isolation.** All tenants share one table (or one Redis hash), and isolation
  is entirely the SDK's key derivation. Any host code with direct adapter or SQL access bypasses
  it. Spec §5.4 asks for "DB policy where practical": consider a per-tenant Postgres row-level
  security policy on a `tenant` column, or a per-tenant Redis prefix.
- **Feature data is user-controlled.** Even with finding 2 fixed, any user who may see a record
  can write it. Host actions must treat `data.<record>.*` and `form.*` inputs as untrusted (spec
  §12: extension drafts never decide authority).
- **The record and the action are not atomic.** An actor can deterministically write the record
  while the action is refused, by reusing a key with different input (`idempotency_conflict` after
  the write). This is documented as by design. It is acceptable only while the host's tables
  remain authoritative.
- **The audit digest is guessable.** The audit `inputDigest` is an unkeyed SHA-256 of
  low-entropy inputs (job id plus booleans), so anyone who reads the audit log can recover the
  inputs by guessing. Use an HMAC with a host key if the inputs are sensitive.
- **Leases follow each process's own clock.** Clock skew between host replicas larger than
  `timeoutMs` + 60 s lets a second replica take over a running lease.
- **Ajv's compile cache grows without limit.** The SDK bounds its own cache of compiled
  declarations (1024), but Ajv keeps every schema it compiled. A stream of distinct declarations
  (a misbehaving runtime) grows memory without bound.
- **A form's conflict state can outlive its panel.** React panels are keyed by position, and
  `FormView` does not clear its saved conflict panel when the panel at its position changes. A
  later "Reload" could then show the previous panel's answer in its place. This was not
  reproduced; it is a same-user UI confusion only.
- **Not exercised against live backends.** Postgres, Redis and SQLite were not run against a
  live server in this review: no own stack was started, and the conformance suite covers them in
  CI. The collation and ordering conclusions are from code and in-memory simulation.

## 7. Recommended before the Phase 2 gate

1. Finding 1: stop evaluating feature-supplied patterns on a backtracking engine, and move value
   validation behind the render gate (finding 7).
2. Finding 2: make record reads and writes host-authorized, by requiring an authorizing resource
   on the same id or adding an explicit record authorization hook, and make collection grants
   explicit.
3. Finding 3: never downgrade an entry whose effect may have committed to "absent". Findings 4
   and 5 can follow (expiry sweeping; key-bound replay detection).
