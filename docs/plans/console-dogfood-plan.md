# Console dogfood plan: Eachform inside its own Console

**Status:** In progress (started 2026-12-06) · **Date:** 2026-12-06 · **Baseline:** `main` at `b921e1c`

**Parent plans:** `docs/plans/adaptive-experience-plan.md` (E1–E7, M5′). This plan does not change
their architecture. It adds a second host, in a second language, and that host is our own Console.

---

## 1. Summary

**Goal.** An organization using the Console (`apps/management`) customizes the Console the way
Dana customizes FieldOps. They open **Customize**, describe what they want, preview it, and publish
it within Eachform's own publish policy. Eachform is the provider, the Console is the host app,
and each customer organization is a tenant.

**Is it easy?** The frontend part is. The backend part is not.

| Layer                       | State today                                                                                                                                                                                 | Work                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| Browser (`@eachform/react`) | Plain React 19 with no Next.js imports. The Console already depends on it for review previews (`resources/js/lib/preview.ts`)                                                               | Small. Mount `EachformProvider`, slots, pages and the Studio drawer in the Inertia layout        |
| Wire protocol and crypto    | `crates/protocol` already has the request signing, response MACs, attestation keys, canonical JSON, digests and typed wire documents that the TS SDK uses. Management already depends on it | None. Reuse it                                                                                   |
| Host backend SDK            | **TypeScript only** (`@eachform/server`, about 60+ modules). The Console backend is Rust (Laravel Rust 0.1.4), so it can't use it                                                           | **Large.** A Rust host SDK, `crates/server-sdk` (`eachform-server`), built level by level        |
| Contract tooling (CLI)      | `check`, `contracts sync`, `doctor` and `dev` load a TS server module in a child Node process (`packages/cli/src/probe*.ts`)                                                                | Medium. A language-neutral probe: a command that prints `describe`, contract and catalog as JSON |
| Studio authoring engine     | Runs **inside the host process** as TypeScript (`@eachform/authoring`)                                                                                                                      | The hardest decision (§4.4)                                                                      |
| Values evaluator            | Only in TS (`@eachform/protocol/values`). Submit-time checks need it on the server                                                                                                          | Port to Rust against shared fixtures                                                             |

So yes, a Rust server SDK is required. The good news is that the parts that are dangerous to get
wrong (signing, MACs, canonical digests, document validation) already exist in Rust and are
already cross-checked against TypeScript.

**Why it's worth it beyond dogfooding.**

- It's the first host that isn't TypeScript, so it proves that the protocol is really portable,
  as the spec claims (§2: "Open SDK/protocol").
- A shared conformance suite for host SDKs keeps two implementations honest and becomes the spec
  for the next language.
- We use Studio and the Console as a customer would, every day.

**Rough size:** 35–50 engineer-days, of which about 8 come before the first slot renders in the
Console (DF-0 and DF-1).

---

## 2. Decisions

### Taken (user, 2026-12-06)

| #   | Topic                          | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Host SDK language              | **A real Rust SDK**, not a Node companion process (alternatives in §8). It amends the spec's locked stack ("Host SDK: TypeScript, Node-first"), so it needs ADR-0044 _Host SDKs beyond TypeScript_                                                                                                                                                                                                                                                                                                                               |
| D4  | Recovery paths are unhookable  | Suspend, disable, rollback, the kill switch, membership and credential management **never** get guard hooks or replaceable regions. A broken Console feature must never block the action that removes it                                                                                                                                                                                                                                                                                                                         |
| D5  | Read-only to start             | v1 exposes **one** low-risk action (`features.addNote`, internal notes). Everything else in the Console is read-only to features. It starts as "review" in the Console's own publish policy                                                                                                                                                                                                                                                                                                                                      |
| D2  | Topology                       | **One control plane in every environment, production included.** The Eachform organization owns an app `console`, and each customer organization is a mapped tenant. It's safe under the conditions in §5.3, and a second control plane would add a dependency rather than remove one                                                                                                                                                                                                                                            |
| D3  | Studio for non-TS hosts        | **Run `@eachform/authoring` as a small Node process beside the host** (`eachform authoring serve`). The Rust SDK's Studio relay calls it with the same HMAC scheme as the runtime. The engine stays host-side, as it is for TS hosts. A hosted engine in the control plane is the likely long-term answer for every non-TS host, and ADR-0044 records it as an open option                                                                                                                                                       |
| D7  | Off for self-hosters           | **The Console's own features are off unless an operator turns them on.** With `EACHFORM_CONSOLE_FEATURES` unset, the Console is exactly today's product: no SDK, no runtime calls, no Customize button, no new processes, no model key. Turning it on is one explicit step (`console:setup`, then the variable and a runtime), and a half-configured setup fails at startup with what's missing. Default migrations need no new database privileges. A self-hosted Console never contacts Eachform's hosted control plane (§5.4) |
| D8  | Who uses Studio in the Console | **Authoring** (open Studio, draft changes): **owners and engineers**. **Publishing** (`canPublish`, re-checked by the relay on every publish, restore and turn off/on): **owners, engineers and publishers**. Viewers can do neither and never see the launcher. Recorded in DF-8b (`docs/dogfood/console-studio.md`)                                                                                                                                                                                                            |

D2 and D3 were proposed in the first draft. The user accepted the plan as a whole ("I like the
plan", "let's start") on 2026-12-06, which takes them. D8 was taken on 2026-12-06 for DF-8b.

### Resolved (user, 2026-12-06)

| #   | Topic              | Resolution                                                                                                                                                                                                                                                                                                                                            |
| --- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D6  | Timing against M5′ | **Work proceeds now.** The draft proposed starting after the M5′ run. The owner-run M5′ stack isn't running and `main` has already moved past its freeze, so waiting buys nothing. DF work leaves `docs/m5/` alone. Host-SDK conformance fixtures are still generated by a script beside the suite (DF-2), so the TS SDK's own tests stay as they are |

---

## 3. Target experience

> Priya is an owner at Northwind, an organization that uses Eachform to customize its own SaaS
> product. Her team keeps a release checklist in a spreadsheet. In the Console she opens a
> feature, clicks **Customize** and types "Before anyone approves a publication, we need a release
> checklist on the feature page: QA sign-off, docs updated, support briefed." Studio adds a
> _Release checklist_ panel to the feature page and a guard on approval. The checklist publishes
> automatically. The guard waits for Eachform's review, because guards always need review. Once
> it's live, **Approve** in the Reviews inbox says "Complete the release checklist first" until
> the boxes are ticked. Another organization's Console is unchanged.

That story uses every level: a slot and a feature-owned collection (Level 2), a guard on a host
operation (Level 4), Studio, and the publish policy.

---

## 4. Architecture

### 4.1 The Console as a host app

| Concept       | In the Console                                                                                                                                                                                                                                                                                                                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider      | The Eachform organization, app `console`, environments `development`, `staging` and `production`                                                                                                                                                                                                                                                                            |
| Tenant        | A customer `Organization`. `tenantId` is the organization's UUID, mapped as an `ExternalTenant` of the `console` app                                                                                                                                                                                                                                                        |
| Actor         | The signed-in `User`. Roles are the membership role (`owner`, `engineer`, `publisher`, `viewer`). Both come from the session and `web::member`, never from the browser                                                                                                                                                                                                      |
| Resources     | Read-only: `apps.list`, `environments.list`, `features.list`, `installations.list`, `reviews.list`, `activity.list`, `members.list`. Each one is authorized with the member's existing abilities                                                                                                                                                                            |
| Actions       | `features.addNote` only (D5)                                                                                                                                                                                                                                                                                                                                                |
| Slots         | `feature.details.sidebar`, `review.request.sidebar`, `overview.attention`                                                                                                                                                                                                                                                                                                   |
| Page surfaces | `custom.page` at `/orgs/{org}/custom/...`                                                                                                                                                                                                                                                                                                                                   |
| Menu          | The Console's main menu. Settings, Members and Credentials are `reserved`                                                                                                                                                                                                                                                                                                   |
| Region        | `overview.main` (Needs your attention, Recent activity)                                                                                                                                                                                                                                                                                                                     |
| Guard hooks   | `publication.approve` and `installation.install`. Never the recovery paths (D4)                                                                                                                                                                                                                                                                                             |
| Storage       | Feature records in the control database, in exactly the TS Postgres adapter's layout: table `eachform.feature_storage` (the adapter's default schema `eachform` and table `feature_storage`; `key text COLLATE "C"` primary key, `value bytea`, `version bigint`) with keys under `eachform/v1/…`. Same names, so the conformance suite checks both SDKs against one layout |

### 4.2 `crates/server-sdk` (`eachform-server`)

- **Framework-neutral core.** It takes `http::Request<Bytes>` and returns `http::Response<Bytes>`,
  as the TS SDK does with Fetch `Request`/`Response`. A thin Laravel Rust adapter lives in
  `apps/management`, not in the SDK, so another Rust host (axum, actix) needs only its own adapter.
- **Same shape as the TS SDK.** `EachformServer::builder()` with `resource`, `action`, `hook`,
  `slot`, `page_surface`, `block`, `region`, `navigation`; `resolve_context` returns
  `TrustedContext`; one `handler` for `slots`, `submit`, `pages`, `page-submit` and `studio`.
- **Reuse, don't re-implement.** The runtime client uses `eachform_protocol::signing`
  (`sign`, `verify_response`, `ResponseKey::derive`) and `attestation`. Every runtime response is
  MAC-checked before it's parsed, and guards fail closed with the same 100 ms ceiling.
- **Schemas** are JSON Schema values (`serde_json`). Deriving them with `schemars` is optional and
  tentative, because it's a new workspace dependency.
- **The rules hold:** no `unsafe`, no `unwrap`/`expect` outside tests, exact pins through
  `[workspace.dependencies]`, TLS 1.3 with X25519MLKEM768 for any non-loopback runtime (reuse the
  management `tls` setup), and files under about 500 lines.

### 4.3 Conformance suite for host SDKs

A host SDK is correct when it behaves like the TS SDK on the same inputs. New
`protocol/conformance/host-sdk/` cases, each one language-neutral JSON:

| Case kind     | Asserts                                                                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------- |
| Contract      | The same registrations give a byte-identical contract bundle and catalog, and the same `sha256:` digests         |
| Runtime calls | For a given handler request and trusted context, the exact signed request sent to the runtime (minus nonce/time) |
| Handlers      | For a scripted runtime response, the HTTP status, problem body and audit events the handler produces             |
| Fail closed   | Bad MAC, timeout, 5xx, malformed body, wrong digest: each gives `unavailable` or the uniform 404                 |
| Values        | The expression and condition cases for the values evaluator                                                      |
| Storage       | Compare-and-set, idempotency keys and access filters against the shared Postgres layout                          |

The TS SDK runs the suite too, so it's the reference rather than a description of it. The
`testing` fake runtime is reused as the scripted runtime.

### 4.4 Studio in a Rust host (D3)

The TS Studio relay does two jobs: relay calls to the control plane, and run the authoring engine
(model calls, `applyOps`, checker, lowering) in the host. The relay is a straightforward port. The
engine is about the size of the CLI's authoring tree, plus E3's tool loop and streaming, and
porting it to Rust would mean keeping two engines in step forever.

So the Rust relay forwards engine turns to `eachform authoring serve`, a Node process that wraps
`@eachform/authoring`, over loopback with HMAC signing. The Rust side keeps everything that needs
authority: the session, CSRF and origin checks, `canPublish`, the live-preview resource reads under
the admin's own authority, and the commit to the control plane. The engine process sees only what
it sees today in a TS host: the catalog, the plans and the admin's messages, never records.

### 4.5 Contract tooling

`eachform.json` accepts a command in place of a module:

```jsonc
{
  "server": { "command": ["cargo", "run", "-q", "-p", "management", "--bin", "eachform-describe"] },
}
```

The command prints `{ describe, contract, catalog }` as JSON on stdout. `check`, `contracts sync`
and `doctor` use it exactly as they use the Node probe today. That's the whole contract between the
CLI and a host in any language.

---

## 5. Operating the Console as a host

### 5.1 Local stack

- `mise run console:dev` starts a runtime for the `console` app that pulls snapshots from the local
  management (`/api/v1/runtime/*`) with a runtime credential, then starts management with
  `EACHFORM_RUNTIME_URL/KEY_ID/SECRET`.
- `console:setup` is a management console command that creates the Eachform organization, the
  `console` app and its environments, maps the local organizations as tenants and pins the
  contract. It's idempotent.
- No request-time loop: a Console request calls its runtime, and the runtime answers from its
  synced snapshot without calling management. Snapshot pulls are asynchronous.

### 5.2 Failure and break-glass

- Slots, pages, regions and menus fall back to the Console's defaults when the runtime is down or a
  feature fails, as they do in any host.
- Guards fail closed, so a runtime outage blocks approvals that have a guard installed. Hooks are
  limited to `publication.approve` and `installation.install` (D4), and the signed installation
  index bypass applies.
- Without `EACHFORM_CONSOLE_FEATURES=on` the Console starts without the SDK: defaults everywhere
  and no guards. Off is the default (D7). Setting it to `off` in a deployment that had it on is the
  break-glass, and management logs and audits that it started that way.

### 5.3 One control plane, production included (D2)

The control plane customizing itself means it serves the features that change its own Console. The circularity
is smaller than it looks:

- **No new outage mode.** The Console already depends on management being up, because it _is_
  management. A separate control plane for the Console would add a second dependency. Either way,
  the Console's runtime keeps serving its last synced snapshot when its control plane is down.
- **No request-time loop** (§5.1). The runtime answers from its snapshot. Snapshot pulls are
  asynchronous.
- **Recovery never depends on features** (D4), and break-glass turns them all off.

The conditions that make it safe:

1. **Feature records live apart from control-plane data.** They go in the `eachform` schema
   (table `eachform.feature_storage`, exactly the TS adapter's layout), and the SDK writes
   through its own pool under a database role (`eachform_storage`) that has `USAGE` on that
   schema and `SELECT, INSERT, UPDATE, DELETE` on that one table, nothing else, as the TS SDK's
   isolation advice says. A migration role creates the table. A bug in the SDK's storage can't
   touch control-plane tables.
2. **The Console's runtime is a separate process with its own credential**, scoped to the
   `console` app, as for any provider.
3. **Break-glass works without a deploy.** `EACHFORM_CONSOLE_FEATURES` is read at startup, so a
   restart with the variable set is enough.
4. **Console features are no exception to the rules.** Eachform's operators review Console guards
   in the same Reviews inbox, under the same floors, as any provider would.

A separate control plane stays possible later: it's a deployment change, since the runtime only
needs a different pull URL. Revisit it only for a concrete reason, such as an incident, a
compliance requirement or a need for a different release cadence.

### 5.4 Self-hosters (D7)

Someone running their own Eachform control plane gets today's Console and nothing more, with no
extra setup:

- **Off unless turned on.** Unset `EACHFORM_CONSOLE_FEATURES` means no SDK is built, no route is
  mounted (the catch-all answers a plain 404), no runtime is called and no Studio launcher is shown.
- **One explicit step to turn on.** `console:setup` creates the provider organization, the
  `console` app, the storage role and the runtime credential. The operator then sets the variable
  and the runtime URL. If any part is missing, startup fails with a message naming it. It never
  half-works.
- **Default migrations need no new privileges.** Creating the `eachform_storage` role needs
  `CREATEROLE`, which a self-hoster's database user may not have, so it lives in `console:setup`,
  not in migrations.
- **Never phones home.** A self-hosted Console's features come from that instance. Nothing points at
  Eachform's hosted control plane.
- **Proved by a test** (DF-7): the Console starts with the variable unset and no runtime, every
  page works, and no request reaches a runtime.

---

## 6. Work packages

| WP   | Branch                     | Owns                                                                                                                                                                                                                                                                                          | Depends on            | Days |
| ---- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ---- |
| DF-0 | `wp/df-0-decisions`        | ADR-0044 _Host SDKs beyond TypeScript_ (D1, D3), this plan's decisions, the Console's contract sketch                                                                                                                                                                                         | —                     | 1    |
| DF-1 | `wp/df-1-spike`            | `apps/management` only: a hand-written signed `resolve-slot` call from a Laravel Rust handler, a catch-all `/api/eachform/{rest}` route, one slot on the feature page with a trusted fixture feature, the runtime pulling from management itself. Record what held in `docs/dogfood/spike.md` | DF-0                  | 3–5  |
| DF-2 | `wp/df-2-host-conformance` | `protocol/conformance/host-sdk/`, a generator script that runs the TS SDK, and a TS test that runs the suite                                                                                                                                                                                  | DF-0                  | 3–4  |
| DF-3 | `wp/df-3-rust-sdk-core`    | New `crates/server-sdk`: runtime client, trusted context, registrations, contract and catalog export, `slots`, health, installation index. Passes the contract, runtime-call and fail-closed cases                                                                                            | DF-2                  | 6–9  |
| DF-4 | `wp/df-4-cli-probe`        | `packages/cli`: command probe in `eachform.json`, used by `check`, `contracts sync`, `doctor`                                                                                                                                                                                                 | DF-3                  | 2–3  |
| DF-5 | `wp/df-5-rust-sdk-pages`   | `crates/server-sdk`: pages, `page-submit`, `submit`, Postgres storage, values evaluator port, navigation, regions, blocks                                                                                                                                                                     | DF-3                  | 8–12 |
| DF-6 | `wp/df-6-rust-sdk-guards`  | `crates/server-sdk`: actions (idempotency, audit), hooks with `evaluate_guard`/`assert_allowed` inside the host's transaction, guard fleet attestation                                                                                                                                        | DF-5                  | 5–8  |
| DF-7 | `wp/df-7-console-host`     | `apps/management`: the Laravel Rust adapter, the Console's contract (§4.1), `eachform-describe`, `console:setup`, `console:dev`, break-glass, the D7 default-off test, `EachformProvider` and slots in the Inertia layout, the `eachform.feature_storage` migration and storage role          | DF-5 (DF-6 for hooks) | 5–7  |
| DF-8 | `wp/df-8-console-studio`   | `crates/server-sdk` Studio relay, `eachform authoring serve` in `packages/authoring`, the Studio drawer in the Console layout                                                                                                                                                                 | DF-7, E3-b            | 5–8  |
| DF-9 | `wp/df-9-dogfood-proof`    | `tests/e2e` and `docs/dogfood/`: Priya's story (§3) from a blank Studio in the Console, another organization unaffected, break-glass on and off                                                                                                                                               | DF-6, DF-8            | 3–4  |

DF-7 runs in three parts. **DF-7a** (`wp/df-7a-console-host`, done, `docs/dogfood/console-host.md`):
the adapter on `eachform-server`, the contract, `eachform-describe`, `console:setup`, D4 and D7 with
the break-glass, and the slots in the Inertia layout. **DF-7b** (`wp/df-7b-console-pages`, done):
the `eachform.feature_storage` migration and storage role, regions, menus and pages (`console:dev`
is not written). **DF-7c** (`wp/df-7c-console-actions`, done): `features.addNote` (D5) with its
audit and notes on the feature page; the `publication.approve` and `installation.install` guard
hooks inside their transactions (D4), with the outage bypass and fleet receipts; both opted into
authoring; `ship`, `doctor` and the Console warn about pages whose records an install does not
grant. `custom.page`'s seven-permission floor stayed until DF-8c's SDK change.

DF-8 runs in four parts. **DF-8a** (`wp/df-8a-studio-relay`, done): the Rust SDK's Studio relay
and `eachform authoring serve`. **DF-8b** (`wp/df-8b-console-studio`, done,
`docs/dogfood/console-studio.md`): the relay in the Console per D8, the engine in `console:dev`,
Customize and the drawer in the Console's layout, and Studio's page under Settings. **DF-8c**
(`wp/df-8c-dogfood-followups`, done): both host SDKs drop the surface permission floor (a slot's
or page surface's resources and actions need only be registered; each keeps its own permissions),
so the Console's slots, `custom.page` and `overview.main` list none and a page asks only for what
it reads; Studio's `canDraft` per author, re-checked by both relays (`studio_drafter_required`)
and hiding drafting in Studio, so a publisher sees no prompt (D8); authoring names the host, not
FieldOps; `console:setup` sets **Recommended** with no action switched on (D5) and never changes a
policy a person saved; `.env.example` lists the Console's settings. **DF-8d**
(`wp/df-8d-publisher-publishes-drafts`, done): a publisher who may not draft lists and opens saved
drafts read only, checks and publishes them (the check is pinned to the draft version they saw:
409 `stale_draft`/`no_draft`), and opens a saved draft's page in the Console (ADR-0028 point 6).

**DF-9** (`wp/df-9-dogfood-proof`, done, `docs/dogfood/report.md`): `console-dogfood.e2e.ts` runs
§3 in Chromium from the Console's own UI on its own stack: a release checklist drafted, previewed
and live under Recommended, ticked through the storage role; Studio refusing a guard; Eachform's
release guard as a template, reviewed in the Console with its evidence; the guard refusing
Northwind's approval in plain words; switching unguarded; break-glass off and on; Birch unchanged.
Two parts of §3 do not hold yet: no guard can read the checklist, so the guard is a stand-in that
refuses major releases, and the feature page's sidebar is not authorable, so the checklist is a
page in the menu (report, rough edges 1 and 3).

**Order.**

```
DF-0 ─► DF-1 (spike) ─► DF-2 ─► DF-3 ─► DF-5 ─► DF-6 ─┐
                                 └─► DF-4             ├─► DF-7 ─► DF-8 ─► DF-9
```

DF-1 comes first on purpose: it proves the riskiest Laravel Rust pieces (a catch-all route, raw
JSON bodies, an outgoing signed HTTP call from a handler, a runtime pulling from the control plane
that serves it) before we write an SDK around them. If Laravel Rust can't do one of them, we record
it and stop, as the rules require.

Nearly every package here is a Rust build. Under the standing limit (no more than two worktree
agents with Rust builds at once), pair DF-2 or DF-4 (TypeScript) with a Rust package.

---

## 7. Exit evidence

- The host-SDK conformance suite passes on both SDKs in `mise run check`.
- Management tests for the Console's contract: actor and tenant come only from the session, a
  non-member gets the uniform 404, resource reads use the member's abilities, recovery paths have no
  hook.
- An e2e of §3 in the Console: a slot with a feature-owned collection, a menu arrangement, a guard on
  approval that needs Eachform's review, another organization unaffected, break-glass restores the
  defaults. **Done in DF-9** (`tests/e2e/src/console-dogfood.e2e.ts`), with a page in the menu
  instead of a slot panel and a guard that cannot read the checklist (`docs/dogfood/report.md`).
- With `EACHFORM_CONSOLE_FEATURES` unset and no runtime, the Console works and sends nothing to a
  runtime (D7). **Done:** `apps/management/tests/console_features_off.rs`.
- `docs/dogfood/report.md` with what was awkward as a customer (the point of dogfooding), and the
  Laravel Rust findings added to `docs/phase3/management.md`'s gap list. **Done** (DF-9 found no
  new framework gap).
- ADR-0044 accepted. **Proposed** after DF-9; the status is the user's call.

---

## 8. Alternatives considered

| Option                                                                                                                                                                                                        | For                                                                                                                                             | Against                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Rust host SDK** (proposed)                                                                                                                                                                                  | Guards run inside management's own transactions. Resources use its models directly. Proves the protocol is portable. A second SDK for customers | The largest option. Two SDKs to keep in step (the conformance suite is the answer)                                                                                                                |
| **Node companion.** Management authenticates, then forwards `/api/eachform/*` to a Node process running `@eachform/server` with a MAC-signed trusted context; resources and actions call back into management | First slot in about a week. Reuses the TS SDK as is                                                                                             | Guards can't run inside management's transaction. Every resource read is a round trip back into management. A second process with authority in the request path. Proves nothing about portability |
| **Rewrite the Console backend in TypeScript**                                                                                                                                                                 | Uses the SDK as is                                                                                                                              | Out of proportion: the control plane is the product's core and is built on Rust for good reasons                                                                                                  |

The companion is a reasonable fallback if DF-1 finds that Laravel Rust can't make outgoing signed
calls from a handler, and it's a pattern some non-TS customers may want anyway.

---

## 9. Risks

| Risk                                                                                         | Mitigation                                                                                                      |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| The two SDKs drift                                                                           | The conformance suite is part of `mise run check`. A new SDK behavior lands with a case                         |
| Laravel Rust 0.1.4 can't do something the adapter needs                                      | DF-1 spike first; verify every API against the bundled skills; record and stop                                  |
| A Console feature locks operators out                                                        | D4 (no hooks on recovery paths), defaults on failure, the installation-index bypass, break-glass                |
| The control plane customizing itself in production                                           | §5.3 conditions: separate schema and database role, scoped runtime credential, break-glass by restart, D4       |
| The work collides with the M5′ freeze                                                        | D6 resolved: the freeze is past; DF work leaves `docs/m5/` alone                                                |
| `arbitrary_precision` in workspace builds with management changes number handling in the SDK | The SDK uses the protocol crate's integer normalization; conformance cases include large and fractional numbers |

---

## 10. Not verified yet

This draft was written from reading the code, without running anything. Before DF-1, confirm
(DF-1 records the rest in `docs/dogfood/spike.md`):

- ~~The size of `packages/server-sdk/src` (estimated at 60+ modules from its imports).~~ Counted in
  DF-0: 117 non-test modules, about 24,300 lines. DF-3 to DF-6 port only what a Rust host needs.
- Laravel Rust 0.1.4 support for a catch-all route and an outgoing HTTP client inside a handler.
- ~~The table layout of the TS Postgres storage adapter, for §4.1.~~ Verified in DF-0:
  `postgresStorageSql()` in `packages/server-sdk/src/storage/postgres.ts` creates
  `"eachform"."feature_storage"` by default, and the reference app uses that name (its migration 0005
  created `adaptive.feature_storage`, renamed to `eachform` by migration 0006 in the protocol
  rename, ADR-0013). Keys are `eachform/v1/<app>/<env>/<tenant>/…` (`storage/keys.ts`).
- That management can open a second database pool under a separate role next to Laravel Rust's
  own, for §5.3 condition 1.
- How much of `@eachform/authoring` the Studio relay calls per turn, for the shape of
  `eachform authoring serve`.
