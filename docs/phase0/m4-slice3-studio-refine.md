# M4 slice 3: refining a feature published from Studio chat

Branch `wp/m4-studio-refine`, on `dfa2a56` (M4 slices 1 and 2). Not committed by the implementing
agent (the lead commits). Decision record:
[ADR-0025](../adr/0025-refining-studio-published-revisions.md) (closes the gap of
[ADR-0024](../adr/0024-studio-draft-publication.md)). Date: 2026-12-04. Toolchain: as pinned in
`mise.toml`, `rust-toolchain.toml` and `Cargo.toml`. No new dependencies.

## The design as built

| Layer           | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control plane   | Migration `2026_12_08_000000_add_studio_conversation_base_lineage.rs` (`studio_conversations.base_candidate_id`, `base_plan_digest`, set together or not at all). `actions/studio_base.rs`: lineage of the installed artifact, its checks, the base and installation views, the change clause. Used by `studio_conversations.rs` (start, turn save, view), `studio_candidates.rs` (build request), `publication_binding.rs` (request/preview blockers), `studio_catalog.rs` (Studio labels in the running revision and history). |
| Server SDK      | `studio-authoring-base.ts`: the conversation's `base` (`origin`, `installedAt`, `plan`, `problem`, checked for consistency) and `installed` (version, origin, cause), strictly read by the relay.                                                                                                                                                                                                                                                                                                                                |
| CLI (engine)    | `authoring/base.ts`: resolves a provider base from the host's plans as before, verifies a Studio-published base (plan digest, pins, plan checker, re-lowered manifest digest) and names changes. `loop.ts`/`candidate.ts` take the base refusal and name the change in `stale_base`; `engine.ts` uses the resolver for turns, views and builds and never shows the plan to the browser.                                                                                                                                          |
| Host (FieldOps) | The conversation names its base ("Refining Equipment management 1.1.0 (your Studio draft 2), installed Dec 5, 2026."); the publishing section labels the running revision and earlier revisions that came from Studio drafts ("1.1.0 (your Studio draft 2)", "Restore 1.1.0"). Pure text in `src/ui/studio-base-text.ts`.                                                                                                                                                                                                        |
| E2E             | `tests/e2e/src/studio-refine.e2e.ts` (steps `studio-refine/steps.ts`) on slice 2's stack (`studio-draft-publish/stack.ts`, now parameterized by `Suite`), own control database `eachform_control_e2e_studio_refine`, two more test-only script steps.                                                                                                                                                                                                                                                                            |

### Base resolution

```
POST authoring/conversations {feature}  (browser names only the feature)
  relay: tenant, actor from the host session ──▶ management POST /api/v1/studio/conversations
     enabled installation (session's environment + tenant + feature) ─▶ installed artifact
       scope_tenant_id = NULL ─────────────▶ provider base (engine matches its own plans by manifest digest)
       scope_tenant_id = tenant ─▶ build run ─▶ studio_candidates (build_run_id, tenant, ready)
                                     ─▶ studio_conversation_drafts (candidate's conversation, draft version)
       checks: candidate manifest = artifact manifest; draft plan/manifest digests = candidate's;
               digest(stored plan) = plan digest; feature-plan of the feature; pins = the start's
       records base_candidate_id + base_plan_digest
  engine (host): digest(plan) = origin.planDigest; plan pins = engine pins = conversation pins;
                 checkPlan ok, same feature; lowerPlan(plan).manifestDigest = base.manifestDigest = origin.manifestDigest
```

The base is selected by the installed artifact only; a newer draft of the earlier conversation, a
pending or refused request, another conversation and the browser never select it. The host re-lowers
(the control plane never compiles a plan); the control plane checks everything it can without
lowering, and both refuse with a reason. Nothing is rebased or rebuilt automatically.

### Verification on every use, and staleness

| When                          | Control plane                                                                 | Engine                                                   |
| ----------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------- |
| Start                         | resolve + check lineage, pins; 409 `base_missing`/`_mismatch`/`_pins_changed` | (view of the created conversation)                       |
| Every read                    | re-resolve, require the recorded lineage; else `plan: null` + `problem`       | verify; a failure is the notice and refuses turns/builds |
| Turn save                     | installation = base (`stale_base`, change named), recorded lineage            | base verified, installation = base (`stale_base`, named) |
| Build request                 | installation = base (`stale_base`, named), recorded lineage                   | base verified, installation = base (`stale_base`, named) |
| Publication request / preview | installation = the draft's base (`stale_base`, named)                         | —                                                        |
| Approval                      | binding re-derived (ADR-0024): a changed base is `stale_approval` `base`      | —                                                        |

The installation now carries its cause: `published` (a Studio request approved), `restored` (a
Studio restore), `provider_restored`, `provider_installed` (from the newest installation revision
and its publication request).

## The chain from the managed e2e

From `mise run e2e:managed -- src/studio-refine.e2e.ts` (first run, 7/7, 40 s). Each row's digests
are asserted equal along the chain (candidate, saved draft, binding `origin.plan`/`planManifest`/
`manifest`, approval, runtime cache envelope, sha256 of the cached manifest blob, snapshot
installation in the runtime's active generation).

| Step                                                                                    | Plan                                                                      | Manifest                                                                  | Artifact                                                                  | Binding                                                                   | Request                                | Generation |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------- | -------------------------------------- | ---------- |
| 1.0.0 (provider plan, base of the first conversation)                                   | committed plan                                                            | from `plan build`                                                         | per run                                                                   | —                                                                         | provider install                       | 2          |
| First publish: 1.1.0, conversation 1 draft 2 (binding `origin.base` = 1.0.0's artifact) | `sha256:419e8772ad6de3dcfa3fb3f2eab6edf25cb0a267b88a658d17274fe5eb82153b` | `sha256:bfd980cbbd047a640f6adc129c42479af81b9d5905371baa1d581208bc968c94` | `sha256:77e3ae587214efa0ba4693dc1af3bd979427f4d52560a4a4bf624a8a77eaafe7` | `sha256:d171a17156af63f3a1a0ac202ac588f43e546fd6893c7d062f2a1e461985a778` | `01a2442f-0518-79a4-b1a7-d4b72ff1ab28` | 3          |
| Conversation 2's base (`base.origin`): conversation 1, draft 2                          | = first publish's plan                                                    | = first publish's manifest                                                | = first publish's artifact                                                | —                                                                         | —                                      | —          |
| Second publish: 1.2.0, conversation 2 draft 1 (`origin.base` = first artifact)          | `sha256:34bf1320d81488d4280b79e10260c6c6f20bc1c356ce0b0a2acd3e4ca0e34778` | `sha256:d552bba2548709b96a04c70115bc610f92d853f8835a6068af54a57292cc463f` | `sha256:92458f57e53236ff113e492d74624277f996b1861039d05deba27b8b3b542234` | `sha256:106ed5c84c31afcb328cf8d4aca2312fd9aa8e9bdcc07395792f590a627f115d` | `01a2442f-2441-7657-98aa-e24a39c3ded2` | 4          |
| Restore of the first Studio revision (rollback request, no approval needed)             | (conversation 5's base: = first publish's plan)                           | = first publish's manifest                                                | = first publish's artifact                                                | rollback binding                                                          | `01a2442f-34b0-7492-a99f-50cad17c77ab` | 5          |

Contract (pinned by every conversation and build):
`sha256:f492ce49c01329e0edbab630cb4ac15b494ccb1b6811057891d6035850108869`; catalog
`sha256:d2634baa65541cd19da7c9cfe41378f53587ec8d4230ceaa0121adf20b2e8c35`. Plan and manifest
digests are deterministic for the scripted conversations; artifacts, bindings and request ids
differ per run (the artifact descriptor names its build run). The full `mise run e2e:managed`
run reproduced the same plan and manifest digests with first artifact
`sha256:578d1066590b0ea7ffe64a4aa76abd8dcdf77109b0cdcad9e05aca5e2073f6a5` (binding
`sha256:8b578dcc73747c2b0f28aef3040ca7bc5768effaaa8b6cb74c86f8c02f447e93`, request
`01a24439-ba1b-780c-80ef-2dff478983d9`, generation 3), second artifact
`sha256:aaad55bb4a2b52c2e55a51bcc9f5766e863aa90e890986f7bbfd53d83c566a53` (binding
`sha256:de9d40f4dc23990ed96d831d7c7279980260f60dfb8a0abd6570b26d4118e225`, request
`01a24439-db62-7a7f-8c00-f4a6542b2a82`, generation 4) and restore request
`01a24439-f958-7fd9-9bfa-e32e912bfb8c` (generation 5). Slice 2's chain in the same run: plan
`sha256:cd415f92…` and manifest `sha256:102fe301…`, unchanged.

## Demo (FieldOps, scripted adapter)

1. Ada (tenant A admin) runs the slice 1/2 demo: draft 2 of Equipment management 1.1.0 (the
   out-of-service page, menu "Shop: out of service"), builds it, reviews it and requests it; the
   provider approves it (`eachform publication approve …`). Studio says "Your organization runs
   revision 1.1.0 (your Studio draft 2)."
2. "Start over", "Start a conversation" on Equipment management: "Refining Equipment management
   1.1.0 (your Studio draft 2), installed <day>." The installed preview shows the shop page.
3. She asks for a change ("Refine test: call the shop page Out-of-service equipment (refined) and
   make it 1.2.0."); the draft keeps the menu entry and the serial-first list and retitles the page.
   "Build draft 1 for review" → "Review build" → "Request publication of 1.2.0"; the provider
   approves; supervisors see "Out-of-service equipment (refined)".
4. In the publishing section, "Earlier revisions" lists "1.1.0 (your Studio draft 2)"; "Restore
   1.1.0" brings back the first page title; the torque wrench record is still there and editable.
5. A new conversation starts from 1.1.0 (your Studio draft 2) again.

Run it like the slice 2 demo (a management with Studio enabled, a build worker, a runtime, the app
with `EACHFORM_AUTHORING_MODEL=scripted`), with the e2e's script steps for step 3.

## Refusals, verbatim

From the managed e2e (relay or control-plane message as shown to the admin):

- Cross-tenant (tenant B's admin, known and random ids alike): 404 `{"code":"not_found"}` for
  reading conversation 2, a turn on it, a build request on it and its publication status.
- Missing base (the saved draft of the lineage is gone): "Studio cannot refine revision 1.1.0 of
  equipment-management: the saved plan of your Studio draft 2 is not on record. Nothing was changed
  and your installed revision keeps running. Restore a revision your provider published, or ask your
  FieldOps provider to publish this change as a revision, then start a new conversation."
- Mismatched base (the saved plan was altered): "Studio cannot refine revision 1.1.0 (your Studio
  draft 2) of equipment-management: the saved plan of your Studio draft 2 does not match the
  installed build (plan digest). Nothing was changed and your installed revision keeps running.
  Studio does not rebuild or move a revision by itself; ask your FieldOps provider to check it."
  (The engine's own check gives "… (manifest digest)" for a plan that has its digest but lowers to
  another manifest: CLI `base.test.ts`.)
- Pins changed (a start pinned to another catalog than the published plan's): "Revision 1.1.0 (your
  Studio draft 2) of equipment-management was written for an earlier version of what FieldOps offers
  features, so Studio cannot refine it as it is. Nothing was changed and it keeps running. Ask your
  FieldOps provider for a revision of the current version, or restore one, then start a new
  conversation."
- Concurrent publish (a conversation open on 1.1.0 while 1.2.0 is approved; its build, refused by
  the engine before anything is sent): "Your organization's installed equipment-management changed
  after this draft was written from revision 1.1.0 (your Studio draft 2): revision 1.2.0 (your Studio
  draft 1) was published. Nothing was built; start a new conversation from the installed revision."
- Concurrent restore (a build made on 1.2.0, requested after 1.1.0 was restored; control plane):
  "Your organization's installed equipment-management changed after this draft was written from
  revision 1.2.0 (your Studio draft 1): revision 1.1.0 (your Studio draft 2) was restored. Start a new
  conversation from the installed revision."
- A turn saved after a publish (management test): "Your organization's installed
  installation-compliance changed after this conversation started from revision 1.1.0 (your Studio
  draft 1): revision 1.2.0 (your Studio draft 2) was published. Nothing was changed; start a new
  conversation from the installed revision."

## Coverage

- E2E `studio-refine.e2e.ts`, 7 tests: first publish with its chain; a fresh conversation on the
  Studio revision (base label and lineage), refined keeping the first change, built, reviewed,
  requested; a conversation open during the second publish cannot build; restore from history with
  a build made on 1.2.0 refused; after the restore the first UI is back, the record readable and
  editable, and a new conversation starts from the first plan; cross-tenant 404s; missing,
  mismatched and differently pinned lineage refused with the live feature and generation unchanged,
  then a repaired lineage works.
- Management `tests/studio_refine.rs`, 3 tests (also a lineage that stops matching after the start:
  `problem` in the view and the turn refused). Behaviour-preserving split: the candidate helpers of
  `tests/studio_candidates.rs` moved to `tests/support/candidates.rs`.
- SDK `studio-authoring-base.test.ts` (3), CLI `base.test.ts` (3; plus updated loop, engine and
  candidate tests), refapp `studio-base-text.test.ts` (1).
- Slice 2's e2e now expects "Your organization runs revision 1.1.0 (your Studio draft 3)." and
  "… 2.0.0 (your Studio draft 1)." (the running revision is labelled).

## Commands and results

Strictly one after another, from the repo root, infra up. Baseline on `dfa2a56`: check (TS 3907,
Rust 383, protocol features 70), onboarding smoke, refapp 136, management 161, e2e 77,
e2e:managed 60.

| Command                                                                                                               | Exit      | Result                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise x -- cargo clippy -p management --all-targets --locked`                                                         | 0         | clean (after removing an unused import and two qualifications in the split helpers)                                                                                                                                                                                                                 |
| `mise run management:test -- -E 'binary(studio_refine) \| binary(studio_candidates) \| binary(studio_conversations)'` | 1, then 0 | first: 2 test-side mistakes (a restore answers 201, not 200; the control plane's 404 body is `{"error":"not_found"}`); after fixing the tests: 10/10                                                                                                                                                |
| `pnpm exec vitest run` (root config) on the SDK studio, CLI authoring and refapp studio tests                         | 0         | 19 files, 155 tests                                                                                                                                                                                                                                                                                 |
| `mise run ts:typecheck`, `pnpm exec oxlint --type-aware --deny-warnings`                                              | 0         | clean (after a test type fix and two lint fixes in `base.ts`)                                                                                                                                                                                                                                       |
| `mise run e2e:managed -- src/studio-refine.e2e.ts`                                                                    | 0         | 7/7, first run, 40 s                                                                                                                                                                                                                                                                                |
| `mise run management:test`                                                                                            | 0         | 164/164 (161 + 3)                                                                                                                                                                                                                                                                                   |
| `mise run refapp:test`                                                                                                | 0         | 137/137 (136 + 1)                                                                                                                                                                                                                                                                                   |
| `mise run e2e`                                                                                                        | 0         | 77/77                                                                                                                                                                                                                                                                                               |
| `mise run e2e:managed`                                                                                                | 0         | 67/67 (60 + 7), first run, no retry needed, 633 s                                                                                                                                                                                                                                                   |
| `mise run onboarding:smoke`                                                                                           | 0         | passed                                                                                                                                                                                                                                                                                              |
| `mise run --continue-on-error check`                                                                                  | 1         | `ts:fmt` fails only on the two untracked plan documents (left untouched); everything else passed: TS tests 3914 passed (3907 + 7), 109 skipped; Rust 383 passed, 12 skipped; protocol features 70; lint, typecheck, deny, fmt, repo lint, contract and protocol drift checks clean; no timing flake |

### Lead gate (2026-12-05)

On `a4936a6`, clean clone, then strictly one after another in the repo:

| Gate                           | Exit | Result                                             |
| ------------------------------ | ---- | -------------------------------------------------- |
| `mise run check` (clean clone) | 0    | TS 3914 passed, 109 skipped; Rust 383; protocol 70 |
| `mise run onboarding:smoke`    | 0    | passed                                             |
| `mise run refapp:test`         | 0    | 137/137                                            |
| `mise run management:test`     | 0    | 164/164                                            |
| `mise run e2e`                 | 0    | 77/77                                              |
| `mise run e2e:managed`         | 1    | 66/67                                              |

The failure was a race in the slice 2 incompatible-restore test (generation 5 read as 4): it read
the runtime generation as soon as Studio showed the installed revision, which follows the
installation rather than the runtime. Fixed in `382aae8` by waiting for the runtime to pass the
generation it had before approval. Then: `e2e:managed -- src/studio-draft-publish.e2e.ts` 0 (8/8),
and the full `e2e:managed` 0 (67/67).

## One-time changes

- New control-plane migration (forward-only): `studio_conversations.base_candidate_id` (references
  `studio_candidates`), `base_plan_digest`, and the check that both are set together.
- The conversation document from the control plane: `base` gains `installedAt`, `origin`, `plan`,
  `problem`; `installed` gains `version`, `origin`, `cause`. The relay requires them (control plane
  and SDK ship together). Studio's features view gains `origin` on the running revision and on
  history entries.
- Stale-base messages name the base and the change (engine and control plane).
- `refusal()` of `@eachform/cli/authoring` takes the base refusal instead of a boolean.
- Studio labels Studio-published revisions ("1.1.0 (your Studio draft 2)") in the running-revision
  line and the history; slice 2's e2e text expectations follow.
- `mise.toml`: only the `e2e:managed` description and its control-database comment changed.

## Gaps

- **Re-resolution on every read.** The control plane re-resolves and re-digests the lineage on each
  conversation read and the engine re-verifies it (lowering cached per plan digest).
- **No rebasing.** A Studio revision pinned to an older catalog or contract cannot be refined; the
  admin restores a provider revision or asks the provider (deliberately out of scope).
- **Conversations from before this slice** on a Studio-published base have no recorded lineage and
  stay `base_unknown`; start a new one.
- **Draft numbers are per conversation**: "your Studio draft 1" can name builds of different
  conversations; the publishing section shows the version next to it.
- Out of scope here: mixed page+guard plans, the frozen M5 suite, external tenant authoring,
  automatic rebasing, live model trials.
