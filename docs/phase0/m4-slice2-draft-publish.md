# M4 slice 2: publishing a Studio draft

Branch `wp/m4-studio-draft-publish`, on `a109cdb` (M4 slice 1). Not committed by the implementing
agent (the lead commits). Decision record: [ADR-0024](../adr/0024-studio-draft-publication.md).
Date: 2026-12-04. Toolchain: as pinned in `mise.toml`, `rust-toolchain.toml` and `Cargo.toml`. No
new dependencies.

## The design as built

| Layer           | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI (engine)    | `plan/lowered-bundle.ts`: a lowered plan as a `source-bundle`, in memory, byte for byte what `plan build` + `feature push` produce (tested against `buildSourceBundle`). `authoring/candidate.ts`: `prepareCandidate` (re-check, re-lower, compare digests, pack, attach fixtures). `publication list` gains an ORIGIN column.                                                                                                                                                                 |
| Server SDK      | `studio-candidates.ts`: candidate records (strictly read), the build input type, `readCandidates`. `StudioAuthoring.prepareCandidate`; operation `POST authoring/conversations/{id}/candidates {draftVersion}`; the relay refuses on the engine's refusal before sending, else sends on a fresh single-use session; conversations carry `candidates`.                                                                                                                                          |
| Control plane   | Migration `2026_12_07_000000_create_studio_candidate_tables.rs`; `actions/studio_candidates.rs` (request), `actions/studio_candidate_status.rs` (settle, views); `publication_binding.rs` (`origin`, `draft`, `policy` members, `blockers`); `publication_requests.rs` (blockers before the digest compare, tenant-scoped offers, named re-check members, `origin` in the provider view); scope refusals in `studio_offers.rs`, `installations.rs`, the Console install grid; handler + route. |
| Build worker    | Unchanged binary. Management leases a scoped run's own source (`build_runs.source_digest`); the artifact copies the run's scope. Behaviour-preserving split: `build_descriptor.rs` (descriptor verification) out of `build_worker.rs`.                                                                                                                                                                                                                                                         |
| Host (FieldOps) | Draft panel: "Build draft N for review", building, "Review build" (the candidate offer's preview package and review in the panel), request, then the publication state next to the draft; follows builds and requests quietly. Publishing section labels "your Studio draft N" offers and reloads after a draft's request. Pure step logic in `src/ui/studio-draft-build.ts`.                                                                                                                  |
| E2E             | `tests/e2e/src/studio-draft-publish.e2e.ts` (stack `studio-draft-publish/stack.ts`, steps `studio-draft-publish/steps.ts`), own control database `eachform_control_e2e_studio_draft_publish`, scripted adapter with three test-only steps.                                                                                                                                                                                                                                                     |

### Where lowering and building run

```
browser ──(host session)──▶ FieldOps relay  POST authoring/conversations/{id}/candidates {draftVersion}
                               │ tenant, actor from the host session
                               ├─▶ management GET conversation (tenant-scoped; 404 for others)
                               ├─▶ host engine prepareCandidate: draft version, base, pins → checkPlan → lowerPlan
                               │        → plan/manifest digests must equal the saved draft's → source-bundle + fixtures
                               └─▶ management POST /api/v1/studio/conversations/{id}/candidates  (fresh session)
                                        └─ re-checks under locks; queues a build run scoped to the tenant
build worker ──lease──▶ the run's own source ──Declared recipe──▶ artifact (scope copied from the run)
next conversation read ──▶ settle: artifact in scope + manifest digest + fixtures ──▶ tenant-scoped offer
```

### Tenant-scoped lineage

The candidate is a build of the provider's feature (same slug, collections and grants, so records
persist), scoped to one tenant at every step: `build_runs.scope_tenant_id` (with its own
`source_digest`, no provider draft), `artifacts.scope_tenant_id`, `studio_offers.tenant_id` and
`candidate_id`. Refusals: the provider's `studio offer` treats a scoped build as not found and
never supersedes a scoped offer; `install` refuses a scoped artifact for another tenant ("No
artifact of this feature has that digest."); the Console install grid hides scoped artifacts;
another tenant gets the uniform 404 for the offer, its preview, its request, the conversation and
its builds. Four triggers (`eachform_artifact_scope_guard`) enforce the same in the database.

### Binding and invalidation

A scoped offer's binding adds `origin` (fixed: conversation, draft, plan, planManifest, base),
`draft` (the conversation's latest draft now) and `policy` (Studio enabled for the tenant now).

| What changed after the review            | Preview                     | Request                     | Approval of an earlier request                     |
| ---------------------------------------- | --------------------------- | --------------------------- | -------------------------------------------------- |
| The admin saved a newer draft            | problem `stale_draft`       | 409 `stale_draft`           | 409 `stale_approval`, "Changed …: draft."          |
| The installation is not the enabled base | problem `stale_base`        | 409 `stale_base`            | 409 `stale_approval`, "Changed …: base."           |
| Studio turned off for the tenant         | (Studio refuses the tenant) | (Studio refuses the tenant) | 409 `stale_approval`, "Changed …: policy."         |
| A newer build, contract or storage       | as ADR-0020                 | as ADR-0020                 | 409 `stale_approval`, names build/contract/storage |

### State machine

Candidate: `building` → `ready` (a scoped offer) | `failed` (`build_failed`, `build_unavailable`,
`fixtures_rejected`, `manifest_mismatch`), settled once on the next conversation read. One live
build per draft version; a failed one may be built again; 10 per conversation. After `ready`, the
ADR-0020 publication states apply unchanged and are shown next to the draft: awaiting approval →
deploying → active (only once the runtime observes the installation) | refused | stale | failed;
replaced later. The installed revision runs until then. Restore is the Studio rollback.

## Digests from the managed e2e

From `mise run e2e:managed -- src/studio-draft-publish.e2e.ts` (first run), draft 3 of the first
conversation (Equipment management 1.1.0: the out-of-service page for supervisors, menu "Shop: out
of service", title "Out-of-service equipment (shop)"). Each `=` is an equality the suite asserts (for
draft 2's build it also asserts the binding's `manifest`, `origin.planManifest` and `origin.base`).

| Step                                                                                                                                                     | Digest                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Saved draft plan (`draft.planDigest` = candidate `planDigest` = binding `origin.plan`)                                                                   | `sha256:cd415f92594094cb52acef4957eaaaca842b4152fdbcc99b3cab8f6dd6465641` |
| Lowered manifest (engine, `draft.manifestDigest`) = candidate `manifestDigest` = cached artifact `manifest.digest` = sha256 of the cached manifest blob  | `sha256:102fe3011af79f9259ccae91b549486e966877209ecf67dbc3736211a2149418` |
| Artifact (candidate `artifactDigest` = request and binding `artifact` = approval = snapshot installation in the runtime cache = runtime acknowledgement) | `sha256:5eeb9a69e463fbbcc6f2c040e494ec0e1784d0220f73199fc8221285504f886e` |
| Review binding (requested from the preview in the browser = `publication approve --binding`)                                                             | `sha256:836951b0d2efe26e13501cc02627391563198758d136742df64130431d0e5aa5` |
| Publication request                                                                                                                                      | `01a24357-207e-7e6d-94a8-14f5b0fffe91`                                    |
| Runtime generation (active in `state.json`, observed by management)                                                                                      | 3                                                                         |
| Contract (pinned by the conversation and the build)                                                                                                      | `sha256:f492ce49c01329e0edbab630cb4ac15b494ccb1b6811057891d6035850108869` |

Request ids and the artifact differ per run (the artifact descriptor names its build run); the plan
and manifest digests are deterministic for the scripted conversation. The full `mise run
e2e:managed` run reproduced the same plan and manifest digests with artifact
`sha256:bbf5f45839f4b2d34c508b01f0c461684346e5ee9871162c3a7b0494e04fc141`, binding
`sha256:0793f009fb69cf9a22591f42275b940e8dffcdfb4ef09182e9cf1233906ef79f`, request
`01a2435f-3fd7-72fd-afa6-dddaca952c4c`, generation 3.

## Demo (FieldOps, scripted adapter)

1. Ada (tenant A admin) writes the M4 slice 1 demo conversation: draft 2 of Equipment management
   1.1.0 (the "Out-of-service equipment" page for supervisors, menu "Shop: out of service").
2. "Build draft 2 for review" → "Building and testing draft 2…" → "Draft 2 was built and tested.
   Review the build before you request it." → "Review build" shows the tested build's preview and
   review → "Request publication of 1.1.0" → "Awaiting approval by your provider". FieldOps users
   still run 1.0.0.
3. The provider sees it with `eachform publication list` (ORIGIN `studio_draft`) and approves it
   with `eachform publication approve <id> --digest <artifact> --binding <binding>`; Studio shows
   "Approved, deploying", then "Active"; supervisors get the "Shop: out of service" menu entry.
4. "Restore 1.0.0" in the publishing section restores the provider revision; records stay.

Run it locally like the M4 slice 1 demo (scripted adapter, a management with Studio enabled, a
build worker and a runtime: the managed e2e stack).

### Refusals, verbatim

From the managed e2e (CLI stderr or relay message, as shown to the provider or the admin):

- Stale approval, policy (Studio turned off for the tenant after the request):
  `error: refused: This request is out of date and cannot be approved. Changed since the request: policy. The tenant must review and request it again.`
- Stale approval, base (the provider disabled the installed revision):
  `error: refused: This request is out of date and cannot be approved. Changed since the request: base. The tenant must review and request it again.`
- Stale approval, draft (the admin refined the draft after asking):
  `error: refused: This request is out of date and cannot be approved. Changed since the request: draft. The tenant must review and request it again.`
- Requesting the outdated build (409 `stale_draft`): "This build is of draft 2, and the
  conversation has moved on to draft 3. Build the latest draft and review it again."
- Duplicates are not refused: a second build request for the same draft returns the existing
  build (200, same candidate id, one build); a second publication request with the same binding
  returns the pending request (same id; the provider lists one request).
- Cross-tenant (another tenant's admin, known ids and random ids alike): 404 `{"code":"not_found"}`
  for the offer's preview, a publication request on it, a build request on the conversation and
  the publication status; the scoped offer is absent from that tenant's features.
- Provider-only: a Studio session token on `POST …/publication-requests/{id}/approve` and on
  `PUT …/installations/tenant-a/equipment-management`: 401.
- Build or validation failure (shown in the draft panel, `fixtures_rejected`): "The build of draft
  1 does not accept FieldOps' sample data, so it cannot be shown as a tested preview or published
  (Preview fixtures: record `sample-eq-1` of `equipment` : "assetTag" is a required property).
  Change the draft and build it again." A failed build (`build_failed`, management test): "The
  build of draft 1 failed: pages/a.json is not pinned (manifest.invalid). Nothing was offered or
  installed; change the draft and build it again."
- Incompatible restore (Studio publishing section): "Revision 1.0.0 cannot be restored:
  'equipment' records may have been saved by revision 2.0.0 in a newer layout that revision 1.0.0
  cannot keep. Your records are unchanged and the current revision keeps running."
- Building a draft that is no longer the latest (control plane, `stale_draft`): "The
  conversation's latest draft is draft {n}, not the one you asked to build. Nothing was built;
  review the latest draft and build it." On a changed base (`stale_base`): "Your organization's
  installed equipment-management changed after this draft was written from revision 1.0.0.
  Nothing was built; start a new conversation from the installed revision."

## End-to-end coverage

`tests/e2e/src/studio-draft-publish.e2e.ts`, 8 tests: build exactly the saved draft and request
it with its origin bound; 1.0.0 live while pending and duplicates answered with what exists;
stale approvals after a policy change, a changed installation and a refined draft (and the old
build refused for the newer draft); provider approval of draft 3 with the digest chain to the
runtime cache and the supervisor's menu; cross-tenant uniform 404s (known and unknown ids alike)
and a Studio session refused (401) by approve and install; restore of 1.0.0 with the record
readable and editable; a draft the sample data rejects shown as a failed build; a storage-layout
draft published and the restore past it refused.

Management integration (`tests/studio_candidates.rs`, 4 tests), CLI (`candidate.test.ts`,
3; `publication-commands.test.ts` updated), SDK (`studio-candidates.test.ts`, 7), refapp
(`studio-draft-build.test.ts`, 3).

## Commands and results

Strictly one after another, from the repo root, infra up. Baseline on `a109cdb`: check (TS 3893,
Rust 383, protocol features 70), onboarding smoke, refapp 133, management 157, e2e 77,
e2e:managed 52.

| Command                                                       | Exit | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise x -- cargo clippy -p management --all-targets --locked` | 0    | clean (after boxing a large enum variant and fixing an import)                                                                                                                                                                                                                                                                                                                                                                                                         |
| `mise run management:test -- -E 'binary(studio_candidates)'`  | 0    | 4/4 (a bare `cargo nextest` first failed to boot: no root `.env` outside mise)                                                                                                                                                                                                                                                                                                                                                                                         |
| `mise run management:test`                                    | 0    | 161/161 (157 + 4)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `mise run refapp:test`                                        | 0    | 136/136 (133 + 3)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `mise run e2e`                                                | 0    | 77/77 (ran before the draft panel's quiet-polling fix, which the non-managed suites do not exercise)                                                                                                                                                                                                                                                                                                                                                                   |
| `mise run e2e:managed -- src/studio-draft-publish.e2e.ts`     | 0    | 8/8, first run, 47.5 s                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `mise run e2e:managed`                                        | 0    | 60/60 (52 + 8), first run, no retry needed, 657 s                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `mise run onboarding:smoke`                                   | 0    | passed                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `mise run --continue-on-error check`                          | 1    | `ts:fmt` fails only on the two untracked plan documents (left untouched). `rust:deny` fails on 15 new RustSec advisories against `wasmtime` 49.0.7 and the other wasmtime/cranelift copy in the lockfile (RUSTSEC-2026-0633 to 0648, not 0644), published after the baseline; `Cargo.lock` is unchanged by this slice. TS tests 3907 passed, 109 skipped; Rust 383 passed, 12 skipped; protocol features 70; lint, typecheck, bans, licenses, sources, repo lint clean |

### Lead gate (2026-12-04)

The first lead run on `5249884` (clean clone) failed four ways, none caused by this slice:
`rust:deny` (the advisories above), `management:test` (`out of shared memory`: concurrent test
processes refreshing a stale schema exhausted the default Postgres lock table), and two timing
flakes (`runtime_reload::a_reload_that_overruns_its_watchdog_makes_the_state_unknown`,
`guard-fleet.test.ts` receipt check). All three non-flake causes were fixed on `main` in separate
branches: Wasmtime `=51.0.1` with the Extism comparison removed (owner decision, ADR-0004
addendum), Postgres `max_locks_per_transaction=256`, and a reload that finishes past its watchdog
counted as an overrun. The slice was then gated merged with that `main` (`08f2dfa`), in a
throwaway commit that was deleted afterwards:

| Gate                           | Exit | Result                                             |
| ------------------------------ | ---- | -------------------------------------------------- |
| `mise run check` (clean clone) | 0    | TS 3907 passed, 109 skipped; Rust 383; protocol 70 |
| `mise run onboarding:smoke`    | 0    | passed                                             |
| `mise run refapp:test`         | 0    | 136/136                                            |
| `mise run management:test`     | 0    | 161/161                                            |
| `mise run e2e`                 | 0    | 77/77                                              |
| `mise run e2e:managed`         | 0    | 60/60, first run                                   |

`main` alone at `08f2dfa`: clean check 0 (TS 3806, Rust 383, protocol 70).

## One-time changes

- New control-plane migration (forward-only): `build_runs.scope_tenant_id`/`source_digest`,
  `artifacts.scope_tenant_id`, `studio_candidates`, `studio_offers.tenant_id`/`candidate_id`, and
  the scope trigger function with four triggers.
- `eachform publication list` prints an ORIGIN column (`offer` or `studio_draft`) between VERSION
  and ARTIFACT; `--json` gains `origin`.
- `mise.toml`: only the `e2e:managed` description and its control-database comment changed.

## Gaps

- **A chat-published revision cannot be refined.** The engine knows bases by the manifest digests
  of committed provider plans; after a draft is published, a new conversation on it is
  `base_unknown`. Fix: the control plane returns the candidate's plan as the conversation base and
  the engine verifies its lowering digest.
- **Settling on read.** A build's outcome is recorded when the conversation is next read (Studio
  polls while building). A scheduled settle would record it without a reader.
- **Several builds of one version.** Each draft build is its own offer of the same version (for
  example 1.1.0 twice); the publishing list labels them "your Studio draft N", and older drafts'
  builds stay previewable (their preview says why they cannot be requested).
- **Out of scope here:** mixed page+guard plans, the M5 suite, external tenant authoring, a demo
  startup script, live model trials.
