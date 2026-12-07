# ADR-0044: Host SDKs beyond TypeScript, starting with Rust and the Console

- **Status:** tentative (DF-0; the DF-1 spike and DF-2/DF-3 verify it)
- **Date:** 2026-12-06
- **Spec refs:** spec §2 (open SDK/protocol, "Host SDK: TypeScript, Node-first"); console dogfood
  plan (`docs/plans/console-dogfood-plan.md`) D1–D6, §4, §5.3; ADR-0003 (runtime sidecar),
  ADR-0005 (protocol), ADR-0010 (cryptography), ADR-0011 (feature storage), ADR-0032
  (`eachform.json`)

## Context

The spec locks the host SDK to "TypeScript, Node-first; React adapter; no Laravel dependency"
and promises an open protocol with "no assumption of framework or language parity beyond initial
TypeScript host support". Every host so far is TypeScript: the reference field-service app and the
e2e hosts all use `@eachform/server` (117 modules, about 24,000 lines).

We want to run Eachform inside its own Console (`apps/management`), so that an organization
customizes the Console the way a provider's customers customize FieldOps. The Console's backend is
Rust (Laravel Rust 0.1.4). It can't load the TS SDK in-process, and guards must run inside
management's own transactions (ADR-0006), so a Node companion in the request path can't do the
job (plan §8).

What already exists in Rust: `crates/protocol` has the request signing, response MACs,
attestation keys, canonical JSON, digests and typed wire documents that the TS SDK uses, and they
are cross-checked against TypeScript by shared fixtures. Management already depends on it.

## Decision

**Host SDKs in languages other than TypeScript are first-class.** This amends the spec's locked
"Host SDK: TypeScript, Node-first". TypeScript stays the reference SDK. The protocol, not either
SDK's code, is the contract between a host and Eachform.

1. **A Rust host SDK, `crates/server-sdk` (`eachform-server`).**
   - A framework-neutral core: one handler takes `http::Request<Bytes>` and returns
     `http::Response<Bytes>`, as the TS SDK does with Fetch `Request`/`Response`.
   - Per-framework adapters live in the host, not in the SDK. The Laravel Rust adapter is in
     `apps/management`; an axum or actix host writes its own thin one.
   - The same shape as the TS SDK: a builder with `resource`, `action`, `hook`, `slot`,
     `page_surface`, `block`, `region` and `navigation`; a `resolve_context` that returns a
     `TrustedContext` from the host's session only; one handler for `slots`, `submit`, `pages`,
     `page-submit` and `studio`.
   - It reuses `eachform_protocol` (signing, response MACs, attestation, canonical digests). Every
     runtime response is MAC-checked before it's parsed. Guards fail closed with the same 100 ms
     ceiling.
   - Feature storage uses exactly the TS Postgres adapter's layout, `eachform.feature_storage`
     with `eachform/v1/…` keys (ADR-0011), so one conformance suite checks both.
   - Repo rules hold: no `unsafe`, no `unwrap`/`expect` outside tests, exact pins through
     `[workspace.dependencies]`, TLS 1.3 with X25519MLKEM768 for any non-loopback runtime.
   - _Tentative:_ schemas are `serde_json` values. Deriving them with `schemars` would be a new
     workspace dependency and is decided in DF-3.

2. **A host-SDK conformance suite is the source of truth** (`protocol/conformance/host-sdk/`,
   DF-2). Language-neutral JSON cases cover contract and catalog bytes and digests, the exact
   signed runtime calls, handler responses for scripted runtime answers, fail-closed behavior,
   the values evaluator and storage semantics. The TS SDK runs the suite too, so a disagreement
   is a bug in one SDK or in the suite, never "TS wins by default". A new SDK behavior lands with
   a case.

3. **A language-neutral CLI probe.** `eachform.json` accepts a command in place of a TS module:
   `"server": { "command": ["cargo", "run", "-q", "-p", "management", "--bin", "eachform-describe"] }`.
   The command prints `{ describe, contract, catalog }` as JSON on stdout. `check`,
   `contracts sync` and `doctor` use it as they use the Node probe today (DF-4). That is the whole
   contract between the CLI and a host in any language.

4. **Studio for non-TS hosts runs the authoring engine in a small Node process beside the host**
   (`eachform authoring serve`, wrapping `@eachform/authoring`). The host SDK's Studio relay keeps
   everything that needs authority: the session, CSRF and origin checks, `canPublish`, live
   preview reads under the admin's own authority, and the commit to the control plane. It calls
   the engine over loopback with the same HMAC scheme as the runtime. The engine sees what it
   sees in a TS host: the catalog, plans and the admin's messages, never records.
   - **DF-8a decided the interface:** `/v1` over loopback, every request HMAC-signed and every
     answer MAC'd: `describe` (protocol, pins, places), `view`, `edit`, `rebase`, `candidate`,
     and a model turn as `POST /v1/turns`, then its events and result by long poll
     (`/v1/turns/{id}/events`) and `stop`. Each poll is a complete signed exchange, so the
     runtime's scheme applies unchanged; a streamed session would have needed a new one. The
     engine never saves: it answers a draft, a refusal or a build, and the relay commits it
     (lease, compare-and-set). The relay refuses an engine whose pins are not the host's own
     contract and catalog digests. The Rust relay passes the same 48 `studio.json` conformance
     cases as the TS one, and `crates/server-sdk/tests/studio_engine.rs` runs it against a real
     engine process (`docs/dogfood/console-studio.md`).
   - _Tentative:_ long-poll latency and the 30 s lease renewal are unmeasured with a real model
     and many concurrent turns; the Console (DF-8b) is the first real load.
   - _Open:_ a hosted engine in the control plane, which would serve every non-TS host without a
     Node process. Recorded as the likely long-term answer, not chosen.

5. **The Console is a host on the same control plane, in every environment.** The Eachform
   organization owns an app `console`; each customer organization is an `ExternalTenant` of it,
   with `tenantId` = the organization's UUID and the actor = the signed-in user and their
   membership role, both from the session only.
   - **Recovery paths are unhookable (D4).** Suspend, disable, rollback, the kill switch,
     membership and credential management never get guard hooks or replaceable regions.
   - **Read-only to start (D5).** One action, `features.addNote`. Everything else is read-only to
     features, and the Console's own publish policy starts at "review".
   - **The control plane customizing itself (plan §5.3):**
     1. Feature records live in the `eachform` schema, written through a second pool under a
        role that may use only `eachform.feature_storage`. DF-1 showed management can open that
        pool beside Laravel Rust's own (`docs/dogfood/spike.md`); transactions on it are
        _tentative_ until DF-5.
     2. The Console's runtime is a separate process with its own credential, scoped to the
        `console` app.
     3. Break-glass without a deploy: `EACHFORM_CONSOLE_FEATURES` is read at startup, and off
        gives the defaults everywhere and no guards.
     4. Console features follow the same rules as any provider's: Eachform's operators review
        Console guards in the same Reviews inbox, under the same floors.
   - **Off for self-hosters (D7, plan §5.4).** Off is the permanent default: unset means today's
     Console with no SDK, runtime or Studio. Turning it on is one explicit step (`console:setup`),
     a half-configured setup fails at startup, default migrations need no new database
     privileges, and a self-hosted Console never contacts Eachform's hosted control plane.

## Alternatives considered

- **A Node companion process** running `@eachform/server` behind management, with a MAC-signed
  trusted context and callbacks into management for resources and actions. Fastest to a first
  slot, but guards can't run inside management's transactions, every resource read is a round
  trip, it adds a second process with authority in the request path, and it proves nothing about
  portability. It stays the fallback if DF-1 finds Laravel Rust can't make signed outgoing calls,
  and a pattern some non-TS customers may want.
- **Rewriting the Console backend in TypeScript.** Out of proportion: the control plane is the
  product's core.
- **Porting the authoring engine to Rust.** Two engines to keep in step forever, for no gain in
  authority, since the engine has none.
- **A separate control plane for the Console.** Adds a dependency rather than removing one: the
  Console already depends on management being up. It stays possible later as a deployment change
  (a different pull URL for the Console's runtime).

## Consequences

- Two host SDKs to keep in step. The conformance suite, run in `mise run check`, is the
  mitigation; it also becomes the spec for a third language.
- The spec's stack table changes: "Host SDK: TypeScript (reference) and Rust; others through the
  protocol and the host-SDK conformance suite".
- A non-TS host needs Node for Studio until a hosted engine exists.
- The control plane serves features that customize itself. The §5.3 conditions and D4 keep that
  from becoming a lockout or a data-access path into control-plane tables.
- Laravel Rust is beta; the adapter's needs (catch-all route, raw body, outgoing HTTP from a
  handler, a second pool) are spiked first in DF-1 and gaps go to `docs/phase3/management.md`.

## Verification

- DF-1 spike (`docs/dogfood/spike.md`): a signed `resolve-slot` call from a Laravel Rust handler,
  a catch-all `/api/eachform/…` route, one slot on the Console's feature page from a runtime
  that pulls from the same management, and the second pool under a separate role.
- DF-4: `eachform.json` `"server"` also accepts `{ "command": [...] }`. The command prints one
  JSON answer, `{ probeVersion: 1, describe, contract, catalog, warnings? }`, specified by
  `packages/cli/eachform-probe.schema.json` and checked strictly (I-JSON, no unknown members,
  contract and catalog parsed as wire documents, digests computed by the CLI). `check`,
  `contracts sync`, `doctor` and `dev` accept either form; `doctor` skips the TS-only checks for a
  command (EF0124 command failed, EF0125 invalid answer).
- DF-2/DF-3: both SDKs pass the host-SDK conformance suite in `mise run check`.
- DF-8a: the Studio relay in both SDKs passes `studio.json` (48 cases), and the Rust relay takes a
  blank feature to a saved draft through a real `eachform authoring serve`, streamed.
- DF-9: the plan's §3 story end to end in the Console, another organization unaffected,
  break-glass restores the defaults.
- Current result (2026-12-07): verified through DF-9. `tests/e2e/src/console-dogfood.e2e.ts`
  runs the Console as a Rust host on `eachform-server` in Chromium: a Studio feature drafted,
  previewed and published live from the Console's drawer through the Rust relay and a real
  engine; its page rendered and submitted through the Rust SDK into `eachform.feature_storage`
  under the storage role; a provider guard on `publication.approve` evaluated inside the
  approval's transaction and refusing with its message (`422 guard_denied`); another
  organization unaffected; break-glass off and on, audited (`docs/dogfood/report.md`). The gaps
  it found are product gaps above the SDK (guards cannot read a tenant's records; the Console has
  no guard fleet to report rollouts), not reasons to revisit this decision.
