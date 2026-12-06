# Host-SDK conformance suite

What every Eachform **server SDK** (the host backend SDK: `@eachform/server` today, a Rust SDK
for the Console next) must do, as data. The TypeScript SDK is the reference: every `expect` in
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
- A resource's `resolve`: the value it resolves to; `null` means not found. Default `{}`.
- An action's `run`: the value it returns. Default `{}`.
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

### Operation cases (runtime calls, fail closed, installation index, handlers)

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
- `call`: one of
  - `handler`: a browser request `{method, path, headers, json | text}` to the SDK's same-origin
    handler (origin `https://app.example.test`);
  - `guard`: `{hook, input, traceId?}` evaluated with the case's context;
  - `health`: the runtime health probe;
  - `refreshInstallationIndex`: one index refresh.
- `expect` (generated):
  - `runtimeRequests`: every request the runtime got, in order: method, path, the `accept` and
    `content-type` headers and **every** `x-eachform-*` header (no other may be sent, and no
    `content-encoding`), and the body as JSON. The bytes sent must be the RFC 8785 canonical form
    of that JSON. The request signature must verify under the suite's key, and `signature` is the
    signature with `signatureVector`'s timestamp, nonce and trace id in place of the fresh ones:
    an SDK with a test seam for its clock and nonce can compare it byte for byte; one without
    still has to match everything else.
  - `response`: the handler's status, the listed headers, and its JSON body.
  - `decision`: the guard decision (`allowed`, `source`, `outcome`, `unavailable.kind`, `reasons`,
    `generation`, `traceId`, `outage`).
  - `health`: the health result.
  - `refresh`: the refresh result (`stored`, `rejected` with the verification error code as
    `detail`, `not_found` or `failed`).

Run the server with the runtime `warmUp` probe off and nothing else configured (no `onAudit`,
no store). The runner settings in `tests/host-conformance/src/operations.ts` are the reference.

#### The scripted runtime

The SDK talks to a local HTTP server that answers each request with the next scripted answer and
records what it got. An answer has:

| Member     | Meaning                                                                                               |
| ---------- | ----------------------------------------------------------------------------------------------------- |
| `status`   | HTTP status, default 200                                                                              |
| `json`     | JSON body; the string `"<traceId>"` is replaced by the trace id of the request being answered         |
| `text`     | Body as these UTF-8 bytes (malformed JSON, a byte-order mark, duplicate members)                      |
| `fixture`  | Body: a file below `protocol/fixtures/`, byte for byte (signed envelopes)                             |
| `patch`    | With `fixture`: set members by JSON Pointer first, then send as JSON (a tampered payload)             |
| `mac`      | Response MAC: `valid` (default), `none`, `other-secret`, `other-key-id`                               |
| `behavior` | `answer` (default), `never` (no answer; the runner advances the SDK's deadline clock), `close` (drop) |

The response MAC is the one the runtime sends (`x-eachform-response-signature`, HKDF-derived key,
see `packages/server-sdk/src/fake-runtime-auth.ts`). A request beyond the script gets a 500 and
fails the case. Why not `startFakeRuntime` from `@eachform/server/testing`: it validates what it
sends, so it cannot send the malformed, unauthenticated or mislabelled answers these cases need.
The scripted runtime reuses its request verification and response MAC.

`never`: the TS runner uses the SDK's manual deadline clock (`useManualDeadlines()` from
`@eachform/server/testing`) and advances it 60 s once the request arrived. Another SDK needs some
way to make its deadline elapse without waiting; that is the one test seam the suite expects.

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

## Checklist

| Case kind                                                             | Status                                   |
| --------------------------------------------------------------------- | ---------------------------------------- |
| Contract bundle and catalog, bytes and digests                        | done (2 cases), Rust digest cross-check  |
| Refused registrations                                                 | done (3 cases)                           |
| Signed slot request per trusted context                               | done                                     |
| Signed guard request (fixed and fresh trace id, `$ref`, big numbers)  | done                                     |
| Guard input refused before the runtime                                | done                                     |
| Health probe                                                          | done                                     |
| Fail closed: missing, wrong-key, wrong-key-id MAC                     | done (slot and guard)                    |
| Fail closed: timeout, dropped connection                              | done (slot and guard)                    |
| Fail closed: 4xx, 5xx, authenticated and not                          | done (slot and guard)                    |
| Fail closed: malformed, BOM, duplicate members, schema, trace id      | done (slot and guard)                    |
| Runtime `unavailable` outcomes                                        | done                                     |
| Installation index: stored, every rejection, not found, failed        | done                                     |
| Outage bypass and its limits                                          | done                                     |
| Slot route protections (CSRF, origin, type, size, parse, method)      | done                                     |
| Per-panel host authorization and allowlists                           | done                                     |
| Values: evaluate/test, field values, stored values, order, day, dates | done; Rust: all 158 in `crates/protocol` |
| Page, page-submit and submit routes                                   | TODO (DF-5/DF-6)                         |
| Feature storage                                                       | TODO (DF-5/DF-6)                         |
| Regions and navigation resolution                                     | TODO (DF-5/DF-6)                         |
| Actions, audit events                                                 | TODO (DF-5/DF-6)                         |
| Guard fleet, response size limits, log events                         | TODO (DF-5/DF-6)                         |

## TODO for DF-5 / DF-6

Cases not written yet, each with what it needs:

1. **Page route** (`POST /api/eachform/pages`): page request signing, page surface `authorize`
   and `recordContext`, access-class role checks, panel drops on a page. Needs a `pageSurface`
   registration with record access (fieldservice.json has one) and scripted page resolutions.
2. **Submit and page-submit routes**: action input validation with `kindValueProblem`, form
   field checks, `SubmitProblem` answers, the action audit event (needs an `onAudit` sink in the
   runner settings and an `audit` expectation member), idempotency keys.
3. **Feature storage**: record create/read/update/list through the host store, compare-and-set
   versions, idempotent creates, access-class filters on lists, `storedKindProblem` on writes,
   record limits. Needs a store fixture format (an in-memory store with seeded records) and an
   expectation member for the store state after the call.
4. **Regions and navigation resolution**: signed region and navigation requests, block props
   validation, reserved menu entries, role-filtered entries, page links with `{slug}`.
5. **Actions called from panels**: `actions` allowlist on submit, action `authorize` and `run`
   failures, `timeoutMs`.
6. **Guard fleet**: several hooks and runtimes, retries if any, cancellation (`cancelled`).
7. **Size limits**: a runtime answer over the response size limit (`invalid_response`), guard
   input over its limit (`input_too_large`).
8. **Log events**: if the event names and fields become part of the contract, an expectation
   member for them (the TS runner already records them: `Observed.logs`).
