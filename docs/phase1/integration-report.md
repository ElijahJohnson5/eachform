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
  rows.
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
