# Host-SDK conformance suite

What every Eachform **server SDK** (the host backend SDK: `@eachform/server`, and
`eachform-server` in `crates/server-sdk` for the Console) must do, as data. The TypeScript SDK is the reference: every `expect` in
these files was generated from it, and `tests/host-conformance` checks on every `mise run check`
that it still conforms. Another SDK conforms when it gives the same results for the same cases.

The suite pins what a host and the runtime can observe: the contract and catalog bytes an SDK
exports, the signed requests it sends to the runtime, what it does with every kind of bad
runtime answer, what its browser handler answers, and the value functions it runs on the
server. It does not pin log wording, timing or internal structure.

## Files

| Path                                | Kind      | What                                                                               |
| ----------------------------------- | --------- | ---------------------------------------------------------------------------------- |
| `registrations/<name>.json`         | input     | What a host registers, as data (`schemas/registrations.schema.json`)               |
| `contract.json`                     | contract  | Registrations in; contract bundle and capability catalog (bytes, digests) out      |
| `runtime-calls.json`                | operation | The exact signed request for a slot, a guard and health, per trusted context       |
| `fail-closed.json`                  | operation | Every bad runtime answer: no panel (503) and an `unavailable` guard decision       |
| `installation-index.json`           | operation | Signed installation index: what is stored or rejected, and the guard outage bypass |
| `handlers.json`                     | operation | The slot route's answers to the browser, and per-panel host authorization          |
| `pages.json`                        | operation | Pages route, `resolvePage`, `listNavigation`; record, collection and query panels  |
| `submit.json`                       | operation | Submit and page-submit routes: field checks, writes, conflicts, replays, audit     |
| `storage.json`                      | operation | The stored layout itself: keys, escaped and hashed indexes, envelopes, registry    |
| `regions.json`                      | operation | `resolveRegion` and `resolveNavigation`: layouts, menu profiles, preview           |
| `actions.json`                      | operation | Buttons, `thenAction`, host `invoke`: authorize, run, idempotency, audit, sweep    |
| `sequences.json`                    | operation | Board moves and step sequences on page forms: journal, partial outcomes, retries   |
| `guard-fleet.json`                  | operation | Guards on fleet members, receipts, readiness attestations, cancellation, warm-up   |
| `studio.json`                       | studio    | The Studio relay's browser answers, control-plane requests and engine calls        |
| `values/*.json`                     | values    | `@eachform/protocol/values` functions the SDK runs server-side                     |
| `schemas/cases.schema.json`         | schema    | Every case file (contract, operation and values suites)                            |
| `schemas/registrations.schema.json` | schema    | Registrations documents                                                            |

Why here and not in a new `protocol/conformance/`: these are shared cross-language fixtures like
the rest of `protocol/fixtures/` (`{description, cases}` files that both languages load by
relative path, digests checked by `crates/protocol`), and the envelopes and trust roots they use
already live here (`signatures/`).

## Registrations

A registrations document holds the server options that shape the contract (`appId`,
`environment`, `permissions`, `roles`, `components`) and an ordered `register` list: resources,
actions, hooks (guard mode, failure policy deny), slots, page surfaces, blocks, regions and
navigation menus. An SDK's **driver** turns it into registration calls, in document order (order
matters: a slot refuses a resource that is not registered yet). The TS driver is
`tests/host-conformance/src/registrations.ts`, about 350 lines.

Behaviour is declared, not coded:

- `authorize`: `allow` (returns exactly true), `deny` (false) or `throw` (throws). Absent: allow.
  An action's `authorize` may also be `never`: it never settles (the runner then advances the
  SDK's deadline clock past the action's `timeoutMs`).
- A resource's `resolve`: the value it resolves to; `null` means not found. Default `{}`.
- An action's `run`: the value it returns. Default `{}`. `runs`: `return` (default), `throw`
  (throws) or `never` (never settles, like `authorize: never`).
- A schema position holds JSON Schema as it is, or `{"$protocolSchema": "<document>"}` for the
  SDK's bundled protocol schema of that name (TS: `protocolSchema(name)`).
- Navigation `pages.href` is a string with `{slug}` standing for the page's slug.

Anything else the format does not name is left unset (default server options).

## Case kinds

### Contract cases (`contract.json`)

Build a server from `registrations`, export the contract and the catalog. `expect` is either
`{refused: true}` (registering, or exporting, must fail) or `contract: {digest, bundle}` and
`catalog: {digest, catalog}`. The SDK's export must be the RFC 8785 canonical form of the
recorded value **byte for byte**, and its digest the recorded `sha256:` digest.
`crates/protocol/tests/host_sdk_contract.rs` recomputes those digests with the Rust
canonicalizer, validates both documents and round-trips them through the typed Rust documents.

### Operation cases (runtime calls, fail closed, installation index, handlers, pages, submit, storage, regions, actions, sequences, guard fleet)

Each file has `server` (the runtime key id and secret the SDK signs with; the origins the browser
routes allow), a `signatureVector` and `cases`. A case gives:

- `registrations`: the registrations document to build the server from.
- `context`: what the host's session resolves to (tenant, actor, optional time zone), or `null`
  for no session.
- `installationIndex` (optional): turns on the signed installation index with a trust root
  (`<file below protocol/fixtures/>#<key of its trustRoots>`), this environment's id and the
  index clock `now`. The SDK fetches the index at start; the runner waits for that fetch (the TS
  runner calls `refreshInstallationIndex()`, which joins the start-up fetch) before the call.
- `runtime`: the scripted runtime's answers, one per request, in order (see below).
- `store` (optional): feature storage for the call, an in-memory adapter seeded from
  `{key: {version, json | text}}`: each key committed `version` times with that value (`json` as
  `JSON.stringify` text, `text` as UTF-8). Keys are the TS Postgres adapter's layout
  (`eachform/v1/…`). Only a case with `store` configures storage and a submit audit sink.
- `requestOrder` (optional): `"path"` sorts the observed runtime requests by path (stably)
  before comparing: for calls that send several requests at once.
- `guardFleet` (optional): guard fleet member names. Each member is a runtime connection to the
  same scripted runtime with the suite's key and secret (so a member's requests look like the
  default runtime's), its own warm-up off.
- `warmUp` (optional): turns on the SDK's runtime warm-up probe (an unsigned `GET /v1/health` at
  start, 1 s). Such a case uses `requestOrder: "path"`: the probe and the call race.
- `call`: one of
  - `handler`: a browser request `{method, path, headers, json | text}` to the SDK's same-origin
    handler (origin `https://app.example.test`);
  - `guard`: `{hook, input, traceId?, member?, cancel?}` evaluated with the case's context;
    `member` names a guard fleet member, `cancel` cancels the evaluation `before` it starts or
    `during` it (once the runtime got the request, which is scripted `never`);
  - `invokeAction`: `{action, input, idempotencyKey, traceId?}`: host code invokes a registered
    action with the case's context; the result is `{output}` or `{error}` (the problem details of
    the action error);
  - `sweepActionResults`: `{tenantId, maxPages?}`;
  - `attestGuardReadiness`: `{member, tenant, hook, challenge}`;
  - `openGuardAttestation`: `{member, token}`; the result is `{claims}` (`null`: not valid);
  - `health`: the runtime health probe;
  - `refreshInstallationIndex`: one index refresh;
  - `resolvePage`: `{surface, path | slug, pageContext}` for the case's context (`null`: signed out);
  - `listNavigation`: `{surface?}`;
  - `resolveRegion`: `{region, context}`;
  - `resolveNavigation`: `{menu?, preview?}`.
- `expect` (generated):
  - `runtimeRequests`: every request the runtime got, in order: method, path, the `accept` and
    `content-type` headers and **every** `x-eachform-*` header (no other may be sent, and no
    `content-encoding`), and the body as JSON. The bytes sent must be the RFC 8785 canonical form
    of that JSON. The request signature must verify under the suite's key, and `signature` is the
    signature with `signatureVector`'s timestamp, nonce and trace id in place of the fresh ones:
    an SDK with a test seam for its clock and nonce can compare it byte for byte; one without
    still has to match everything else. A request whose body is not canonical JSON (the TS SDK's
    `guard-readiness` body is `{"tenant","hook","challenge"}` in that order) also records its
    exact body as `text`.
  - `response`: the handler's status, the listed headers, and its JSON body.
  - `decision`: the guard decision (`allowed`, `source`, `outcome`, `unavailable.kind`, `reasons`,
    `generation`, `traceId`, `outage`).
  - `health`: the health result.
  - `refresh`: the refresh result (`stored`, `rejected` with the verification error code as
    `detail`, `not_found` or `failed`).
  - `result`: what a `resolvePage`, `listNavigation`, `resolveRegion`, `resolveNavigation`,
    `invokeAction`, `sweepActionResults`, `attestGuardReadiness` or `openGuardAttestation` call
    returned, as plain JSON.
  - `store` (cases with `store`): every entry after the call, in the seeding format; a value is
    `json` when its UTF-8 text parses as a JSON object (compared as parsed JSON, so member order
    is not pinned), else `text`.
  - `audit` (cases with `store`): the `submit-audit-event`s the sink received, in order.
  - `actionAudit` (cases with `store`, when any): the `action-audit-event`s the action audit sink
    (`onAudit`) received, in order; `durationMs` is `<any>`.

Run the server with the runtime `warmUp` probe off (unless the case turns it on) and nothing else
configured (storage, the submit audit sink and the action audit sink only for a case with
`store`, guard fleet members only for a case with `guardFleet`). The runner settings in
`tests/host-conformance/src/operations.ts` are the reference.

#### The scripted runtime

The SDK talks to a local HTTP server that answers each request with the first unused scripted
answer (in script order; an answer with a `path` only for a request to that path) and records
what it got. An answer has:

| Member     | Meaning                                                                                               |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| `status`   | HTTP status, default 200                                                                              |
| `json`     | JSON body; the string `"<traceId>"` is replaced by the trace id of the request being answered         |
| `text`     | Body as these UTF-8 bytes (malformed JSON, a byte-order mark, duplicate members)                      |
| `fixture`  | Body: a file below `protocol/fixtures/`, byte for byte (signed envelopes)                             |
| `patch`    | With `fixture`: set members by JSON Pointer first, then send as JSON (a tampered payload)             |
| `mac`      | Response MAC: `valid` (default), `none`, `other-secret`, `other-key-id`                               |
| `behavior` | `answer` (default), `never` (no answer; the runner advances the SDK's deadline clock), `close` (drop) |
| `path`     | Answer only a request to this path (e.g. `/v1/resolve-navigation`)                                    |
| `padTo`    | Pad the body with spaces to this many bytes (a body over a size limit), before the MAC                |
| `headers`  | Extra response headers (e.g. `x-eachform-guard-attestation`), sent before the MAC headers             |

The response MAC is the one the runtime sends (`x-eachform-response-signature`, HKDF-derived key,
see `packages/server-sdk/src/fake-runtime-auth.ts`). A request beyond the script gets a 500 and
fails the case. Why not `startFakeRuntime` from `@eachform/server/testing`: it validates what it
sends, so it cannot send the malformed, unauthenticated or mislabelled answers these cases need.
The scripted runtime reuses its request verification and response MAC.

`never`: the TS runner uses the SDK's manual deadline clock (`useManualDeadlines()` from
`@eachform/server/testing`) and advances it 60 s once the request arrived. Another SDK needs some
way to make its deadline elapse without waiting; that is the one test seam the suite expects. A
host callback that never settles (`authorize: never`, `runs: never`) is handled the same way: the
driver signals that it stalled and the runner advances the clock. With `cancel: during` the runner
cancels the call instead of advancing the clock.

### Studio cases (`studio.json`)

The Studio relay (`{base}/studio/...`, ADR-0019, ADR-0023, ADR-0044) as a browser sees it, with
a scripted control plane and a scripted authoring engine. `server.allowedOrigins[0]` is the
Studio origin. A case gives:

- `registrations` and `context` as above. The Studio author is `context` (`null`: no session)
  with `studio.canPublish` and `studio.canDraft`.
- `studio`: `canPublish`; `canDraft` (default `true`). Before any session, a drafting request
  (a new conversation, a turn or its status, events and stop, an edit, `POST drafts`, a running
  turn's preview) is 403 `studio_drafter_required` without `canDraft`; building a saved draft
  for publishing (`candidates`), a publication, a restore or a turn-off/on is 403
  `studio_publisher_required` without `canPublish`; reading saved drafts (the list, a
  conversation, a saved draft's preview, `GET drafts/{id}`) is 403 `studio_publisher_required`
  without either. A build names the draft version the browser saw: the relay refuses 409
  `stale_draft` (or `no_draft`) before the engine when the saved draft is another. `engine` (authoring on: the scripted engine below), `features`,
  `blank`; `preview` (live preview through the server's own preview).
- `sessions` (optional): `{status}`: the session exchange refuses with it. Otherwise each
  `POST sessions` with the broker token gets a fresh token (`session-token-<n>`).
- `controlPlane`: the scripted answers `{method, path, status?, json?}` (`path` below
  `/api/v1/studio/`); each answers the first request with that method and path not answered
  yet. A request with no answer gets a 500 and fails the case.
- `call`: the browser request `{method, path, headers, json | text}`.

The scripted engine has `places`, the `view` it gives of any conversation, and the answers of a
model turn (`turn: {events, response}`), `edit`, `rebase` and `candidate`. The TS runner passes
it to `createStudioHandlers` as a `StudioAuthoring`; a host whose engine runs out of process
(the Rust SDK: `eachform authoring serve`) runs it as that process, with the same answers, its
`pins` the host's own contract and catalog digests. Each call is recorded as `{op, input}`:
`view` `{conversation}`, `respond` `{conversation, message, expectedVersion, place?}`, `edit`,
`rebase` and `candidate` with their inputs.

`expect`: `response` (status, the listed headers, and `json`, or for a turn's
`text/event-stream` its `events` as `{id, event, data}`), `controlPlaneRequests` (method, path,
`auth`: `broker`, `session` for a token the scripted control plane issued, or `other`, and the
body as `json`) and `engineCalls`. A session's `nonce` and a turn id the relay made up are
`<any>`. The runners wait until no request arrives for 150 ms before comparing (a turn cancels
on the control plane after its last event).

### Values cases (`values/*.json`)

Each file names its `function`; each case holds the inputs and one generated result member.

| File                 | Function                                             | Inputs                                   | Result               |
| -------------------- | ---------------------------------------------------- | ---------------------------------------- | -------------------- |
| `evaluate.json`      | `evaluate` / `test` (computed values and conditions) | `expression` or `condition`, `scope`     | `value` or `holds`   |
| `field-values.json`  | `kindValueProblem` (submitted form values)           | `field`, `value`, `choices`, `locale`    | `problem`            |
| `stored-values.json` | `storedKindProblem` (record writes)                  | `schema`, `value`                        | `problem`            |
| `order.json`         | `compareFieldValues` (sign) / `recordComparator`     | `a`, `b`, `choices` / `records`, `order` | `compare` / `sorted` |
| `request-day.json`   | `requestDay`                                         | `epochMs`, `timeZone`                    | `day`                |
| `dates.json`         | `isCalendarDate`, `isUtcInstant`                     | `value`                                  | `is`                 |

An absent `value` (or `a`, `b`) means no value (`undefined`), not `null`.

## Placeholders

Values an SDK draws fresh are written as placeholders in expectations, and match any well-formed
value: `<traceId>` (32 lowercase hex; binds, so every `<traceId>` of one case is the same value),
`<nonce>` (32 hex), `<timestamp>` (integer milliseconds), `<signature>` (`v1=` and 64 hex),
`<diagnosticId>` (32 hex) and `<any>` (any value: free-text `detail` diagnostics and latencies).
`<traceId2>` and `<traceId3>` bind like `<traceId>`, for a call that uses several trace ids (a
menu's own call, a page's second resolution). `<instant>` (`YYYY-MM-DDTHH:MM:SS.mmmZ`) and `<day>`
(`YYYY-MM-DD`) stand for times the SDK took from its clock (record timestamps, `now.today`).
`<epochMs>` stands for a time in milliseconds since the epoch that the SDK took from its own
clock and stored (an idempotency entry's `expiresAt`, a sequence journal's `createdAt`): any safe
integer of at least 10^12. Times a case seeded are kept literally.
A case that passes a `traceId` gets it back literally. Objects match by exact key set; numbers by
value.

## Running the suite in a new SDK

1. Write the driver: registrations document in, a configured server out.
2. Contract cases: export and compare canonical bytes and digests, or expect a refusal.
3. Operation cases: a scripted runtime per the table above (port
   `tests/host-conformance/src/scripted-runtime.ts`), the runner settings above, and a matcher for
   placeholders (`placeholders.ts`). Verify every recorded request signature with the suite key.
4. Values cases: call the SDK's own value functions. A Rust SDK uses `eachform_protocol::values`,
   which passes every values case (`crates/protocol/tests/host_sdk_values.rs`).
5. Run every file; list the cases you skip, with the reason, in your SDK's README.

Regenerate expectations only from the TS SDK: `pnpm --filter @eachform/host-conformance
generate`, then `mise run fmt`, then review the diff. A changed expectation is a behaviour change
every SDK must follow. `node --conditions=@eachform/source tests/host-conformance/scripts/explain.ts
"<part of a case name>"` prints what the TS SDK logged and answered for matching cases.

## Behaviour a port must match

Things the cases pin that are easy to get wrong:

- Signed bodies are canonical JSON; request headers are exactly `accept`, `content-type` and the
  four `x-eachform-*` signing headers (key id, timestamp in ms, nonce, `v1=` signature).
- The trusted context's `timeZone` is never sent to the runtime (`runtime-calls.json`); roles keep
  the host's order.
- A runtime answer is authenticated (response MAC under the SDK's key id and key) before it is
  parsed; a 200 without a valid MAC is `unauthenticated_response`, never parsed. Then the body is
  parsed strictly (no BOM, no duplicate members), schema-checked, and its `traceId` must be the
  request's: otherwise `invalid_response`.
- A non-200 is `runtime_rejected` whatever its MAC (the MAC decides only whether its error code is believed); a dropped connection `runtime_unreachable`; a
  deadline `timeout`. The runtime's own `unavailable` outcome is passed through with its kind.
- The slot route answers every runtime failure with 503 `{"error":"unavailable","diagnosticId"}`
  and never a partial list; a panel naming a resource or action outside the slot's allowlist, or
  whose resource the host refuses, throws on or does not find, is dropped alone and the others
  keep their order.
- Identity before lookup: without a session the route answers 401 even for an unknown slot.
- Outage bypass (ADR-0008): an outage is no connection, a deadline, a 200 without a valid MAC, or
  a 5xx (MACed or not) except an authenticated `503 installation_state_unknown` (the same 503
  without a MAC is an outage). With a stored, valid index, a tenant the index does not list, or
  lists without that hook, is then allowed with `source: installation-index` and an `outage`
  member. Never an outage: any 4xx (401 included) and every MACed 200, including the runtime's
  own `unavailable` outcomes.
- Registration order matters: a slot refuses a resource that is not registered yet.
- A slot's or page surface's allowlisted resources and actions need only be registered: each
  keeps its own permissions, which need not be among the surface's (the runtime withholds a
  panel or page whose installation was not granted them). A surface's own `permissions` may be
  empty, and the catalog still offers it to authoring; only resources and actions need
  permissions to be authorable (`surface-permissions`).
- The catalog's `renderer.nodes` and `pageNodes` lists derive from the protocol's UI-tree schema;
  they change when the protocol adds a node.
- Values: text orders by UTF-16 code unit, not code point or locale; text length limits count code
  points; digits in dates are ASCII only (a Rust `\d` is Unicode: use `[0-9]`); `requestDay` keeps
  the zone spelling the host gave (`utc` stays `utc`) and falls back to UTC for an unknown,
  malformed or over-long zone; a negative zero result is `0`; exact-decimal limits apply to
  operands as well as results.
- The SDK calls `kindValueProblem` without a locale, so money limit messages follow the host
  process's default locale; the cases fix `en-US`.
- The browser route's error bodies are `JSON.stringify` output, not canonical JSON (the cases
  compare parsed JSON, so either passes).
- A page create's record id is the first 32 characters of
  base64url(SHA-256(`eachform.page.create\n<tenant>\n<feature>\n<collection>\n<actor>\n<idempotencyKey>`)),
  so a retried create finds its own record; a conflict whose current record carries the same
  attempt tag, actor and body is a replay (`replayed`), not a 409.
- Submit problems are `application/problem+json`; field errors are sorted by the field's place in
  the form, and a required field the user left empty gets its error even when other fields fail.
- A query panel reads at most 200 records (pages of 50, by creation) and says `truncated` when more
  remain; the per-anchor read check runs before any record is shown.
- A region or menu call's runtime deadline is the smaller of its timeout and 1 s; a menu sends
  its `resolve-slot` and the page listing concurrently.

## Checklist

| Case kind                                                              | Status                                   |
| ---------------------------------------------------------------------- | ---------------------------------------- |
| Contract bundle and catalog, bytes and digests                         | done (3 cases), Rust digest cross-check  |
| Refused registrations                                                  | done (3 cases)                           |
| Signed slot request per trusted context                                | done                                     |
| Signed guard request (fixed and fresh trace id, `$ref`, big numbers)   | done                                     |
| Guard input refused before the runtime                                 | done                                     |
| Health probe                                                           | done                                     |
| Fail closed: missing, wrong-key, wrong-key-id MAC                      | done (slot and guard)                    |
| Fail closed: timeout, dropped connection                               | done (slot and guard)                    |
| Fail closed: 4xx, 5xx, authenticated and not                           | done (slot and guard)                    |
| Fail closed: malformed, BOM, duplicate members, schema, trace id       | done (slot and guard)                    |
| Runtime `unavailable` outcomes                                         | done                                     |
| Installation index: stored, every rejection, not found, failed         | done                                     |
| Outage bypass and its limits                                           | done                                     |
| Slot route protections (CSRF, origin, type, size, parse, method)       | done                                     |
| Per-panel host authorization and allowlists                            | done                                     |
| Values: evaluate/test, field values, stored values, order, day, dates  | done; Rust: all 158 in `crates/protocol` |
| Page, page-submit and submit routes                                    | done; Rust passes all                    |
| Feature storage (layout, CAS, replays, registry, limits)               | done; Rust passes all, also on Postgres  |
| Regions and navigation resolution                                      | done; Rust passes all                    |
| Submit audit events                                                    | done                                     |
| Response and input size limits                                         | done                                     |
| Aggregates in query panels (bounded scan, `truncated`, grouping)       | done; Rust passes all                    |
| Actions: buttons, `thenAction`, allowlist, `invoke`, timeout, audit    | done (29 cases); Rust passes all         |
| Action idempotency: replays, `unknown`, quota, sweep                   | done; Rust passes all, also on Postgres  |
| Board moves and step sequences (journal, partial outcomes, retries)    | done (24 cases); Rust passes all         |
| Guard fleet: member guards, receipts, readiness, cancellation, warm-up | done (19 cases); Rust passes all         |
| Studio relay: refusals, canPublish, canDraft, errors, turns, preview   | done (68 cases); Rust passes all         |

Pass counts (DF-8d): the TS runner passes all 547 tests (every case in every file). The Rust
runner (`crates/server-sdk/tests/conformance`) passes every operation case: runtime-calls 12,
fail-closed 39, installation-index 25, handlers 16, pages 44, submit 39, storage 16, regions 21,
actions 29, sequences 24, guard-fleet 19, studio 68, plus the 6 contract cases; the cases with a
`store` also on Postgres. The values files run in `crates/protocol` (all 158).

## Out of scope

Nothing is left to do for host SDKs. These are deliberately not pinned:

- **Log events.** Event names and fields are not part of the contract (the TS runner records
  them as `Observed.logs`, and nothing compares them). If they ever are, add an expectation
  member for them.
- **Timing and retries.** Latency budgets are the timing suite's (`mise run test:timing`), not
  this one's; the SDKs do not retry guard calls, so there is nothing to pin.
- **`visible` callbacks on menu entries.** A TS-only host callback (arbitrary host code, not
  data); the Rust SDK filters entries by roles only.
- **Waiting for a pending warm-up.** TS guards wait for it (at most 1 s, before their deadline);
  the Rust SDK's guards do not. The cases pin the probe's request, not the wait.
