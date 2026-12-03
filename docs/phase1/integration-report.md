# Phase 1 integration report: Adaptive in the reference app

**Date:** 2026-12-02 · **Work package:** P1-E · **Branch:** `wp/p1e-integration` · **Baseline:**
`ref-app-baseline` · **Spec:** §1, §4.3, §4.4, §12, §14

**Result.** All seven exit-gate items pass (`mise run e2e`: 25 tests, real runtime, built app,
Postgres, Chromium; 6 consecutive green runs on the final code, 3 against the runtime binary
and 3 against its container, ~10–14 s each).
A handwritten feature changes completion for tenant A only, tenant B is unaffected, a direct API
or batch call can't bypass the guard, and local setup is documented. The integration is **not**
small: 346 handwritten lines of product-specific glue (442 with comments) against the < 100 line
aspiration of §4.4, plus 378 lines of glue tests. Most of the excess is avoidable with SDK work
listed in §5. One finding is a correctness problem, not only DX: the first guarded call in a
fresh process exceeded the 100 ms budget and failed closed (§4, F1).

**Update (DX1, 2026-12-03).** The SDK work package that followed this report fixed F1–F3, F5,
F7–F12 and F14 in the SDKs and removed the app's workarounds: the glue is now **203 code lines**
(was 349 on `main`), the cold first call no longer fails closed, and the compliance flow can be
finished in the browser. Before/after numbers and what is left are in [§8](#8-after-dx1).

**Who integrated.** An AI coding agent with the whole repository and its docs in context, not a
fresh external developer. Wall-clock times below are that agent's and say little about what a
human needs (§4.4 asks for an external developer without coaching; that test is still open).
The useful signals are the steps, the errors, the places where the docs were not enough, and the
line counts.

## 1. Exit gate (docs/plans/phase1-plan.md)

| #     | Criterion                                                                        | Result           | Evidence (tests/e2e)                                                                                                                                                                                                                                                                                                                  |
| ----- | -------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Tenant A, commercial > $5,000, missing evidence: blocked with the reason         | **Pass**         | Server action: `browser.e2e.ts` clicks "Complete job", the page shows "This job can’t be completed yet." + "3 verified photos required, 2 provided". REST: 422 with `reasons`, one requirement at a time (photos, checklist, approval). Batch: failure line `completion_blocked`, exit 1. Also blocked for supervisors and admins     |
| 2     | Tenant A with full evidence: completes                                           | **Pass**         | 3 verified photos + checklist (REST) + supervisor approval (REST) → 200; same through the batch (exit 0) and through the page (checklist and approval buttons, then the supervisor completes). Boundary: 500000 completes, 500001 → 422. Standard and small commercial jobs complete without evidence                                 |
| 3     | Tenant B, same job shape: completes, slot renders nothing                        | **Pass**         | REST 200 and batch exit 0 for a 750000 commercial job without evidence; slot route `{ panels: [] }`; in Chromium no panel and "Complete job" works                                                                                                                                                                                    |
| 4     | Tenant A's job page shows the inspection panel with `jobs.get` data              | **Pass**         | Slot route returns `inspection-panel` with `{ id, kind, valueCents: 750000, status, photoCount: 3, verifiedPhotoCount: 2, checklistComplete, supervisorApproved }`, updated after new evidence; Chromium shows the alert, counts and badges in the app's styles. Other technician / other tenant / unknown job id → no panel, no data |
| 5     | Runtime unreachable or bad signature: tenant A's guarded completion fails closed | **Pass**         | Runtime down (app pointed at a closed port), wrong key (app signing with another secret), runtime hung (SIGSTOP / `docker compose pause`; fails in < 2 s via the 100 ms deadline, then recovers): REST 503 `completion_unavailable`, slot 503, batch exit 1. **Tenant B also fails closed** in all three (documented default, §7)     |
| 6     | Browser can't reach the runtime; tenant and actor come from the session          | **Pass**         | Every request the page makes in Chromium goes to the app origin; the slot response contains no runtime host or key; slot route rejects a missing CSRF header, foreign `Origin`, cross-site `Sec-Fetch-Site` (403) and no session (401); `tenantId`/`actor` in the body or slot context → 400; REST ignores them (404/403)             |
| 7     | `mise run check` + a CI `e2e` job                                                | **Pass** (local) | `mise run check` green. CI job `e2e` added (compose Postgres + `adaptive-runtime:dev` image + Chromium, `E2E_RUNTIME=compose`), actionlint clean; locally green in compose mode. Not yet run on GitHub                                                                                                                                |
| (§12) | Non-supervisor can't approve                                                     | **Pass**         | Technician → 403 `approval_forbidden` (also for their own job), no record; another tenant's supervisor → 404; the page shows no approve button to technicians                                                                                                                                                                         |

Also covered below the e2e level (`mise run refapp:test`, against a fake runtime that checks
signatures): the exact snapshot and trusted context sent, mapping of every outcome on every entry
point, no guard call when the app's own checks fail, and that the hook schema accepts and
rejects every protocol fixture exactly like `protocol/schemas/reference/job.beforeComplete@1.0.0.input`.

## 2. What was built

| Step | Commit(s)                                                                               | Category     |
| ---- | --------------------------------------------------------------------------------------- | ------------ |
| 1    | `feat(refapp): add inspection checklist and supervisor approval records`                | host logic   |
| 2    | `feat(refapp): register the Adaptive contract on the server`                            | glue         |
| 2b   | `build(refapp): build the @adaptive packages before the reference app`                  | build        |
| 3    | `feat(refapp): guard job completion on the authoritative path`                          | glue         |
| 4    | `build(refapp): export the Adaptive contract and check it for drift`                    | build        |
| 5    | `feat(examples): bundle the installation-compliance feature`, `build(examples): …`      | feature      |
| 6    | `feat(refapp): install installation-compliance for tenant-a locally`, `build(infra): …` | config/build |
| 7    | `feat(refapp): render the job sidebar feature slot`                                     | glue         |
| 8    | `fix(refapp): read job evidence with one query at a time`                               | host logic   |
| 8    | `fix(refapp): warm up the runtime client before the first guard call`                   | glue         |
| 9    | `build(e2e): …`, `test(e2e): cover the Phase 1 exit gate`, `ci: …`                      | tests        |

Decisions taken here:

- **REST status for a denial: 422** `{ error: "completion_blocked", message, reasons: [{ feature,
  code, message }] }`. 409 already means "state conflict" (already completed); a client should be
  able to tell "add evidence" from "reload". Unavailable: **503** `{ error:
  "completion_unavailable", message, traceId }`.
- **Snapshot inside the lock.** The guard runs after `loadAndLockJob` (`FOR UPDATE`) and
  `assertCanComplete`, before `markComplete`, in the same transaction. The checklist and approval
  writers take the same row lock and the records are insert-only, so nothing the guard saw can
  change before commit (spec §4.3 race note; comment in `completion-guard.ts`). Photo
  verification has no write path in the app at all yet.
- **Contract committed** (`adaptive/contracts/fieldservice.contract.json`) with a canonical-JSON
  drift check in `check` (`refapp:contract-check`), like `protocol:check`.
- **Feature bundle is a build output** (`target/features/installation-compliance`). Guard WASM is
  not bit-reproducible (`docs/phase0/sandbox.md`, finding 5; two consecutive builds here gave
  different digests), so a committed `manifest.json` would always be stale. The committed
  authoring manifest is `feature.json`. Digests: RFC 8785 canonical JSON for JSON files, raw bytes
  for WASM, as the protocol's `digest` definition says; the runtime accepts both for JSON.
- **Runtime config dir is assembled** (`target/refapp-runtime`) by copying: the runtime rejects
  paths and symlinks that leave the config dir, so the contract and bundle can't be referenced in
  place.
- **Batch exit status** stays 1 for any failed job; blocked and unavailable jobs get distinct codes.

## 3. Steps, time and errors

Agent wall clock (from the work log and commit times; reading the listed docs came first and is
included in "setup"):

| Step                                                   | Time    | Errors and lookups                                                                                                                                                                      |
| ------------------------------------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setup and reading (worktree, `.env`, bootstrap, infra) | ~8 min  | `mise run check` baseline 136 s (Rust cold). Read 11 docs + SDK sources (below)                                                                                                         |
| 1 Host evidence (tables, RBAC, REST, UI, tests)        | ~3 min  | 2 lint rounds (test helper scoping, assertion-less test)                                                                                                                                |
| 2 Contract registration + fake runtime + tests         | ~4 min  | F2, F3, F5 found; 2 lint rounds (`no-unsafe-type-assertion`, `valid-expect`); `@adaptive/source` scripts need `--conditions`                                                            |
| 2b Next.js can't resolve the source condition          | ~1 min  | F4                                                                                                                                                                                      |
| 3 Guard on `completeJob`, error mapping, tests         | ~2 min  | none; all existing completion tests (races, RBAC) passed unchanged against an allowing runtime                                                                                          |
| 4 Contract export + drift check                        | < 1 min | `writeContract` output isn't formatter-stable → canonical comparison                                                                                                                    |
| 5 Feature bundle (UI tree, manifest, script)           | ~2 min  | F6                                                                                                                                                                                      |
| 6 Runtime config + compose                             | ~4 min  | Image build 85 s (cached layers). Runtime loaded the bundle first time                                                                                                                  |
| 7 Slot route, provider, host components                | ~3 min  | F7 (slot 403 from `127.0.0.1`), F8, F9                                                                                                                                                  |
| 8 E2E harness + 25 tests + CI                          | ~12 min | Round 1: 3 failures (test bugs: cloned a completed job; `Completing…` detaches the button before the commit; TRUNCATE deadlock with an in-flight render → retry). Compose mode: F1, F11 |
| 9 Docs                                                 | ~10 min |                                                                                                                                                                                         |

Docs and code consulted: `CLAUDE.md`, phase 1 plan and shared contracts, ADR-0006, spec §1/§4/§12,
reference app README and code, `packages/server-sdk/README.md` **and its sources**
(`server.ts`, `registry.ts`, `slot-handler.ts` to confirm the context object passed to resolvers
is the one `resolveContext` returned, `contract.ts` for the file format, `testing.ts`),
`packages/react-sdk/README.md` and `components.tsx`/`feature-slot.tsx` (no panel wrapper),
`protocol/README.md` (UI subset, digests, signing), `infra/runtime/README.md` (config rules: clear
and sufficient), `crates/runtime/src/installations/mod.rs` (digest acceptance; the README already
states it), the guest SDK build module. Needing the SDK sources at all is itself a finding: the
READMEs don't say how to get the host user into a resolver or how the slot route decides origin.

## 4. Friction, by priority (input for SDK/DX work, spec §4.4)

| ID  | Severity | Friction                                                                                                                                                                                                                                                                                                                                                                                                     | Workaround here                                                                         | Suggested fix                                                                                                                                            |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | **High** | **The first guard call in a process fails closed.** The 100 ms hook budget includes the HTTP round trip, and Node loads its HTTP client lazily: the first `fetch` to the runtime took ~150 ms (115–239 ms in the batch), later ones 2–19 ms. Every fresh batch run lost its first job to `timeout`; the app would deny the first completion after every deploy. Only found in compose mode (slower loopback) | `adaptive.runtimeHealth()` once at startup (`instrumentation.ts`, batch entry point)    | SDK warms its client and connection on creation (or `adaptive.ready()`); exclude connection setup from the hook deadline; document it in the SDK README  |
| F2  | Medium   | Resolvers only get `{ tenantId, actor: { id, roles }, context }` typed as `TrustedContext`. Applying the app's own access rule needs the app's user object                                                                                                                                                                                                                                                   | `WeakMap<TrustedContext, Actor>` filled by `resolveContext` (relies on object identity) | `createAdaptiveServer<THost>()` with `resolveContext` returning `{ tenantId, actor, host }` and `host` passed to `authorize`/`resolve`                   |
| F3  | Medium   | The protocol's own reference hook schema can't be registered: it `$ref`s `../common.schema.json` and the SDK accepts only local refs                                                                                                                                                                                                                                                                         | 42-line inliner (`protocol-schema.ts`) + a fixture-equivalence test                     | Ship self-contained reference schemas, or let the SDK bundle known protocol refs                                                                         |
| F4  | Medium   | Next.js 16 (Turbopack) has no custom resolve conditions, so the workspace's `@adaptive/source` export can't be used; the app needs `dist/` built first, and `ts:refapp` had to depend on the whole `tsc -b`                                                                                                                                                                                                  | `ts:refapp` depends on `ts:typecheck`; `sdk:build` for `refapp:dev`                     | Publish/consume built packages (what a vendor gets anyway); keep `dist/` fresh in dev                                                                    |
| F5  | Medium   | No test helpers exported: the SDK's fake runtime (`testing.ts`) is internal                                                                                                                                                                                                                                                                                                                                  | 117-line fake runtime in the app                                                        | `@adaptive/server/testing` with a signature-checking fake runtime and decision builders                                                                  |
| F6  | Medium   | Guard modules aren't reproducible, so the feature manifest can't be committed or reviewed as source                                                                                                                                                                                                                                                                                                          | Manifest is a build output; authoring `feature.json` committed                          | Reproducible guard builds (known WP-B-R finding 5); until then, a bundle CLI that owns this                                                              |
| F7  | Medium   | The slot route compares `Origin` with the origin of `request.url`. `next dev` gives route handlers `http://localhost:3000` whatever the `Host` header says, so browsing `http://127.0.0.1:3000` makes every slot request 403 and **the panel silently doesn't render** (the app's own CSRF check uses `Host` and passes). ~5 min to diagnose                                                                 | Documented: use `localhost`, or set `slotRoute.allowedOrigins`                          | Log the rejected and expected origin server-side; mention framework `request.url` behaviour in the README; consider `Host`-based matching like the app's |
| F8  | Low      | `AdaptiveProvider` needs a client object, so Next.js App Router needs an app-owned `'use client'` wrapper component                                                                                                                                                                                                                                                                                          | `job-sidebar-slot.tsx` (22 lines)                                                       | A ready `<AdaptiveSlot endpoint=… />` client component, or a provider that creates its own client                                                        |
| F9  | Low      | No per-panel wrapper in `HostComponents`, so the app's card style can't wrap each panel                                                                                                                                                                                                                                                                                                                      | Tailwind child selector on a wrapper div                                                | `Panel` host component                                                                                                                                   |
| F10 | Low      | Raw JSON Schema plus a TS interface for each shape (the app doesn't use Zod); `jsonSchema<T>` doesn't check they agree                                                                                                                                                                                                                                                                                       | ~45 duplicated lines                                                                    | Zod-first examples; a type generator from JSON Schema                                                                                                    |
| F11 | Low      | Every guard error path needs host error classes and three mappings (action, REST, batch): ~100 lines that look the same in every app                                                                                                                                                                                                                                                                         | `CompletionBlockedError`/`CompletionUnavailableError`                                   | Export documented error types with `reasons` and `kind`, plus a recommended HTTP mapping                                                                 |
| F12 | Low      | `authorize` and `resolve` can't share work, so the job is read twice per panel                                                                                                                                                                                                                                                                                                                               | accepted                                                                                | Let `authorize` return data for `resolve`, or one `load` callback                                                                                        |
| F13 | Low      | The guard reports only its first failing requirement, so users fix one thing per attempt                                                                                                                                                                                                                                                                                                                     | accepted (feature code)                                                                 | Feature-side: report all missing evidence in one message                                                                                                 |
| F14 | Info     | Without runtime settings the module warns at import: 6 times during `next build`                                                                                                                                                                                                                                                                                                                             | accepted                                                                                | —                                                                                                                                                        |

Not product friction: the host bug fixed in step 8 (three queries in parallel on one transaction
client) was the integrator's own, found by pg's deprecation warning in the e2e batch runs.

**No SDK, runtime or protocol change was needed.** Every issue above was worked around in the app
without weakening a security property.

## 5. Effort: files and lines vs `ref-app-baseline`

Counted under `apps/reference-field-service/` with `git diff ref-app-baseline..wp/p1e-integration`
split by commit (glue and host logic are in separate commits). "Code" excludes blank and comment
lines. The README is counted separately.

| Category                                                                                | Files  | Lines added (code) | Removed |
| --------------------------------------------------------------------------------------- | ------ | ------------------ | ------- |
| **(a) Adaptive glue, handwritten production code**                                      | 15     | **442 (346)**      | 6       |
| (a) host component adapters (`adaptive-components.tsx`; excluded from the §4.4 metric)  | 1      | 69 (65)            | 0       |
| (a) config: `adaptive.local.json`, `package.json`, `tsconfig.json`, `vitest.config.ts`  | 4      | 30                 | 4       |
| (a) generated: exported contract                                                        | 1      | 213                | 0       |
| (a) tests and test doubles (fake runtime, setup, 2 test files, 1 changed assertion)     | 5      | 378 (335)          | 0       |
| **(b) host business logic** (evidence tables, services, RBAC, REST, page card, queries) | 13     | **410 (335)**      | 8       |
| (b) host tests                                                                          | 2      | 185 (164)          | 1       |
| README                                                                                  | 1      | (docs)             |         |
| **Total distinct files touched** (4 files are in both (a) and (b))                      | **38** |                    |         |

Files touched by both (a) and (b): `actions.ts`, `page.tsx`, `jobs-api.ts`, `errors.ts`.

Where the 346 glue code lines go:

| Part                                                                                                              | Code lines |
| ----------------------------------------------------------------------------------------------------------------- | ---------- |
| Server setup: `createAdaptiveServer`, env, `resolveContext`, trusted context + host-actor map, `tenantExternalId` | ~45        |
| Resource `jobs.get`: schemas, TS types, authorize/resolve, mapping                                                | ~75        |
| Hook registration + protocol schema inliner (F3)                                                                  | ~45        |
| Guard call in `completeJob` + snapshot builder                                                                    | ~40        |
| Error classes and their mapping in server action, form, REST, batch (F11)                                         | ~70        |
| Slot: registration, route, client wrapper, page                                                                   | ~25        |
| Contract export script                                                                                            | ~26        |
| Warm-up (instrumentation, batch) (F1)                                                                             | ~8         |

Outside the app (not vendor glue, but part of making it run): feature bundle script and authoring
files (`examples/`, ~200 lines), 88 lines of mise tasks, the CI job (28), and the e2e package
(~1000 lines).

### Against the §4.4 budgets

| Tier                                          | Target (fresh developer) | Here                                                                                                                                                                                       |
| --------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1: one slot and read resource                 | 30 min                   | ~12 min agent time (steps 2, 7 and their share of 6); for a human, add finding F2, F4, F7 by reading SDK sources                                                                           |
| 3: one authoritative blocking hook + fixtures | under half a day         | ~10 min agent time (steps 3–5); the fixture-equivalence test came for free from the protocol fixtures                                                                                      |
| Glue lines for slot + resource + guard        | < 100 (aspirational)     | **346 code lines: missed by 3.5×.** With F1–F3, F5, F8, F10–F12 fixed in the SDK, an estimated 150–180 remain (setup ~30, resource ~40 with Zod, guard + mapping ~60, slot ~15, export ~5) |

The < 100 target looks reachable only if the SDK also owns the guard error mapping and the slot
client component, and the host already uses Zod. The rest of the line count is inherent: the
evidence snapshot and the host's access rule have to be written by the host.

## 6. Limitations

- Integrated by an AI agent that had already read the spec and the SDK sources; no external
  developer has tried it. Times are not human times.
- Installations come from a local file; there is no control plane, no signed snapshot, no
  rollout. The installation index for "tenant has no guards" therefore can't be cached (§7).
- Phase 1 UI subset only: the panel is read-only. The spec's demo also needs a host action and
  feature storage for the checklist (Phase 2); here the checklist and approval are plain host
  records written by host buttons and endpoints.
- Photo verification has no write path in the app; the e2e tests insert verified photos as host
  rows. (Closed in DX1, §8.)
- One guard, one hook, one tenant with an installation. Deny-wins across two guards is covered
  by the runtime's own tests, not end to end.
- Local `mise run e2e` uses the debug runtime binary by default; CI uses the container. The CI job
  has not run on GitHub yet.
- The e2e suite shares the reference app's `fieldservice_test` database with `refapp:test`; don't
  run both at once.
- The batch command keeps going after an unavailable decision and fails each job; there is no
  "stop on first unavailable".

## 7. Open question: runtime outage and tenants without installations

Observed: with the runtime down, signing with the wrong key, or hung, **tenant B's completions
fail with 503 too**, although tenant B has no feature installed. The app can't distinguish "tenant
B has no guards" from "the runtime would have said so", and the spec forbids treating an
unavailable registry as "nothing installed". So an Adaptive outage stops job completion for every
tenant of the vendor, including ones that never bought a feature. That is a strong argument a
vendor will raise before adopting this.

Options, to decide before Phase 3:

1. **Signed, cached installation index in the SDK** (the plan's candidate): the runtime or control
   plane signs "tenant → hooks with guards" with a generation and expiry; the SDK lets tenants
   without guards for this hook through while the index is valid, and fails closed for the rest
   or after expiry. Needs revocation semantics (a newly installed guard must not be skipped while
   an old index is cached) and a maximum staleness.
2. **Per-hook opt-in for tenants**: the host tells the SDK which tenants are enrolled (from its
   own billing records) and only calls the runtime for them. Simple, but moves installation truth
   into the host and can drift from the runtime.
3. **Keep failing closed for everyone** and make the runtime highly available next to the app
   (it's a local sidecar with no control-plane dependency at request time). Honest, but makes the
   sidecar a hard dependency of every guarded operation.

Whatever is chosen, the hung-runtime case matters as much as the down case: the 100 ms deadline
bounds it (the e2e test fails closed in under 2 s end to end), but every guarded request waits
that long during an outage.

## 8. After DX1

**Work package:** DX1 · **Branch:** `wp/dx1-sdk-experience` · **Date:** 2026-12-03. The SDKs took
over what the first integration had to write by hand; the reference app was then simplified to
use them, in separate `refactor(refapp)` commits. One host feature (photo verification) was
added in its own commit and is counted as host logic.

### Method

Same scope and definitions as §5: files under `apps/reference-field-service/`, measured against
`ref-app-baseline`; "code" excludes blank and comment lines; glue and host logic are told apart by
the commit that wrote them (they never share a commit). Because DX1 rewrote and deleted glue, the
counts are of **lines that exist in the tree**, attributed with `git blame` to their commit, not of
lines ever added. On `main` (the P1-E result plus the later origin/allowlist and MAC hardening)
this method gives 349 glue code lines against §5's 346 and exactly §5's 335 host lines, so the two
are comparable. Commit classes: glue = `3baccc1 6eca7ab a410d77 728b476 172c1df 63f5ec3 f93af9a
2b8a032 a575c75 9b2727c 72f60cb`; host = `f9fac47 2f51fde 020d060`; excluded: the Postgres TLS
commit `56a3f5a` (2 lines) and README-only commits.

### Before and after

| Category                                                                | `main` (before) files / lines (code) | After DX1 files / lines (code) |
| ----------------------------------------------------------------------- | ------------------------------------ | ------------------------------ |
| **(a) Adaptive glue, handwritten production code**                      | 15 / 453 (**349**)                   | 12 / 271 (**203**)             |
| (a) host component adapters (`adaptive-components.tsx`, not in §4.4)    | 1 / 69 (65)                          | 1 / 77 (70)                    |
| (a) config: `adaptive.local.json`, `package.json`, `tsconfig`, `vitest` | 4 / 29 (27)                          | 4 / 29 (27)                    |
| (a) generated: exported contract (unchanged digest)                     | 1 / 213                              | 1 / 213                        |
| (a) tests and test doubles                                              | 5 / 420 (368)                        | 4 / 275 (243)                  |
| **(b) host business logic**                                             | 13 / 410 (**335**)                   | 16 / 605 (**493**)             |
| (b) host tests                                                          | 2 / 185 (164)                        | 3 / 416 (369)                  |

Glue code lines: **349 → 203 (−42 %)**; glue test lines 368 → 243 (−34 %). The host-logic
growth (+158 code, +205 test) is the new photo verification (migration, service, REST route,
server action, page control), not glue. Deleted glue files: `instrumentation.ts`,
`src/server/adaptive/protocol-schema.ts`, `src/ui/job-sidebar-slot.tsx`,
`src/test/fake-runtime.ts`; `src/scripts/complete-jobs.ts` is back to its baseline text.

Where the 203 glue code lines go, against §5's breakdown:

| Part                                                                                  | §5 (P1-E) | After DX1 | What changed                                                                     |
| ------------------------------------------------------------------------------------- | --------- | --------- | -------------------------------------------------------------------------------- |
| Server setup: imports, `createAdaptiveServer`, env, `resolveContext`, trusted context | ~45       | 40        | `runtimeFromEnv()`; `host` replaces the WeakMap; no import-time warning          |
| Resource `jobs.get`: schemas, types, authorize/resolve                                | ~75       | 54        | types inferred from the schemas; one read via `authorized(details)`              |
| Hook registration + protocol schema inliner                                           | ~45       | 10        | `protocolSchema('job.beforeComplete@1.0.0.input')`; inliner deleted              |
| Guard call in `completeJob` + snapshot builder                                        | ~40       | 29        | `assertAllowed` throws the SDK's errors; no decision mapping                     |
| Error classes and their mapping in server action, form, REST, batch                   | ~70       | 37        | SDK errors with the app's codes (`errorCodes`), `detail`, `blockReasons`, status |
| Slot: registration, route, client wrapper, page                                       | ~25       | 18        | `<AdaptiveSlot>` in the server component; wrapper deleted; `Panel` card          |
| Contract export script                                                                | ~26       | 15        | `adaptive.checkContract()` replaces the canonical comparison                     |
| Warm-up (instrumentation, batch, test setup)                                          | ~8        | 0         | the SDK warms its connection                                                     |

Against the §4.4 aspiration (< 100 lines for slot + resource + guard): 203 is 2× instead of
3.5×, and slightly above §5's 150–180 estimate. What remains is mostly the host's own content:
the job view and its schema (33), the evidence snapshot (≈20), the access rule and the
resolve mapping, the app's error messages, and the contract script. Reaching < 100 would need a
contracts CLI (no export script), and either Zod-like terser schemas or accepting that output
schemas are part of the vendor's product surface, not glue.

### Friction items

| ID  | Status       | How (SDK) / why not                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | **Fixed**    | `createAdaptiveServer` starts one unsigned `GET /v1/health` in its constructor's tick (loads the HTTP client, opens a keep-alive connection; never blocks or throws; its answer decides nothing). A guard or slot request arriving while it runs waits for it first, at most 1 s, once per process, abortable, and only then starts its own deadline: one-time setup is outside the budget, the 100 ms for evaluation is unchanged. Proven by a test that makes the first guard call of three fresh Node processes against the signing fake (allowed, so within budget and MAC-verified), tests for the bound and the abort path, and the e2e batch test, whose first job now runs in a fresh process without warm-up code |
| F2  | **Fixed**    | `resolveContext` may return `host` (typed, inferred: `createAdaptiveServer<THost>`); resolvers get it; the SDK copies only `tenantId`/`actor` out (frozen) and never sends, logs or exports `host`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| F3  | **Fixed**    | The SDK bundles references to the protocol's own schema `$id`s into `$defs` at registration (deterministic; validated against every schema-stage fixture of three protocol documents); `protocolSchema(name)` returns a typed protocol schema. No protocol change; the app's contract digest is unchanged                                                                                                                                                                                                                                                                                                                                                                                                                  |
| F4  | Not fixed    | Re-checked with Next.js 16.4.6: Turbopack has no custom resolve conditions (`resolveAlias` knows only `browser`), `transpilePackages` doesn't pick exports. Per-entry `resolveAlias` to `src/` bundles, but duplicates every exports map in `next.config.ts`, still needs `tsc -b` declarations for the type check (TS6305), and stops the app from running what vendors install. The app keeps `dist/` (README, tooling notes)                                                                                                                                                                                                                                                                                            |
| F5  | **Fixed**    | `@adaptive/server/testing`: signing fake runtime (signature, key, skew, nonce replay, response MAC, protocol-validated documents), per-call `decide` with `decisions.*`, recorded `calls`/`slotCalls`, `panels`, impostor mode, `reset()`. Separate entry point; a test walks the main entry's imports to prove nothing test-only is reachable                                                                                                                                                                                                                                                                                                                                                                             |
| F6  | Not in scope | Guard builds are still not reproducible (Phase 3 build worker)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| F7  | **Fixed**    | A rejected `Origin` logs `adaptive.slot.origin_rejected` with received and expected origin and the fix (`allowedOrigins`/`APP_ORIGIN`), once per distinct origin (max 32, unprintable input not echoed); the browser still gets a bare 403. README text corrected (it's `APP_ORIGIN` now, not `request.url`). Host-header matching was **not** added (see below)                                                                                                                                                                                                                                                                                                                                                           |
| F8  | **Fixed**    | `<AdaptiveSlot name context endpoint components … />` and `AdaptiveProvider endpoint=…` create their own client; a server component renders them with serializable props and host components from a `'use client'` module. Bundle guard test green                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| F9  | **Fixed**    | `Panel` host component wraps each panel and each fallback (default: no element)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| F10 | **Fixed**    | `jsonSchema({...})` infers the value type from the schema literal (type/properties/required/items/enum/const/anyOf/oneOf; anything else `unknown`); the schema is returned unchanged, so validation is unaffected                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| F11 | **Fixed**    | `GuardDeniedError`/`GuardUnavailableError`: stable `code` (or the hook's `errorCodes`), `status` 422/503, `detail`, `blockReasons`, `traceId`, `toProblemDetails()`/`toResponse()` (RFC 9457, no internals)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| F12 | **Fixed**    | `authorize` may return `authorized(value)`, an unforgeable grant whose value reaches `resolve` as `authorized`; `authorize` stays mandatory and only exactly `true` or a grant allows (the record itself or a `{ value }` look-alike does not); `resolve` returning null drops the panel (`not_found`). Rationale in the server SDK README                                                                                                                                                                                                                                                                                                                                                                                 |
| F13 | Not in scope | Feature-side (report all missing evidence at once)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| F14 | **Fixed**    | `runtimeFromEnv()` never logs; without a runtime the SDK warns once at the first guard/slot call. `next build` now prints nothing (was 6×)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

Also new: `adaptive.checkContract(file)` (canonical drift check), and the photo verification
write path, which closes the §6 limitation "Photo verification has no write path": the browser
e2e test now verifies the third photo through the job page before approving and completing.

### Security properties kept, and conveniences not taken

- **Fail closed** is unchanged: the warm-up never produces a decision, and a guard that waited
  for it still evaluates under its own deadline. Rejected: excluding _every_ connection setup
  from the deadline (a hung runtime would then hold each request for longer than the budget);
  only the one-time, bounded wait is outside it.
- **Response MAC** unchanged; the fake runtime MACs like the runtime, so host tests can't pass
  against answers the SDK would refuse; impostor mode makes the negative case one line.
- **Tenant and actor only from the host session**: `host` travels next to the trusted context
  but is never serialized; the SDK now copies `tenantId`/`actor` out of what `resolveContext`
  returns instead of passing the host's object around.
- **Host-side resource allowlist and authorization**: unchanged; the grant keeps `authorize`
  mandatory. Rejected: "`resolve` may return null" as the only mechanism (it invites
  `authorize: () => true`).
- **CSRF/origin checks**: unchanged. Rejected: matching `Origin` against the `Host` header
  (§4's suggestion for F7), which a DNS-rebinding page controls; and treating `localhost` and
  `127.0.0.1` as one origin. The fix is diagnostics only.
- **Problem details** carry codes, reasons and the trace id, never the runtime URL or the
  unavailable kind. The origin log line is bounded and sanitized against log flooding.
- **Schema references**: only protocol schemas bundled with the SDK are inlined; nothing is
  fetched, and any other remote `$ref` is still a registration error.
- **TLS settings**: untouched.

### Gates (DX1, own stack: Postgres 54370, S3 8370)

All green, run one after another on the final code: `mise run check` (49 s; 1517 TS tests,
`next build` prints no Adaptive warning), `mise run refapp:test` (93 tests),
`mise run management:test` (28), `mise run tls:check` (11), `mise run e2e` with the runtime
binary (25 tests, 12 s) and once more with `E2E_RUNTIME=compose` (25 tests), the mode in which
F1 was found: the batch command's first job, in a fresh process with no warm-up code, gets its
decision in time.
