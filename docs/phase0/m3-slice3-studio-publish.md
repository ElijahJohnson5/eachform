# M3 slice 3: Studio preview, exact publication and compatible rollback

Branch `wp/m3-studio-publish`, on `d257768` (`wp/r1-split-large-files`). Not committed by the
implementing agent (the lead commits). Decision record:
[ADR-0020](../adr/0020-studio-preview-publication-and-rollback.md). Date: 2026-12-04. Toolchain:
as pinned in `mise.toml`, `rust-toolchain.toml` and `Cargo.toml` (laravel-rust 0.1.4).

**Base branch.** `d257768` is the tip of `wp/r1-split-large-files`: M3 slices 1 and 2 plus the
behavior-preserving splits of the server SDK facade and `eachform plan check`, and the e2e
start-up fixes this suite relies on (the phase 2 runtime started in global setup, waiting for the
drawn post-submit state). Building on `main` would have re-done those splits under this slice.

## The design as built

A FieldOps tenant admin opens **Studio** (`/studio`, host admins only) from the host session. The
host relay exchanges the session for a one-time Studio session per request (M1); everything below
is scoped to that session's environment and tenant.

| Layer                  | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Control plane: data    | Migration `2026_12_05_000000`: `studio_offers` (one per environment and artifact; superseded by a newer build of the same version), `publication_requests` (kind publish/rollback, state, canonical `binding` and `binding_digest`, decision; composite FK to the tenant's environment, check constraints, at most one `awaiting_approval` per tenant and feature), `installation_revisions` (append-only history of every installation change, baseline backfilled). Models in `src/models/publication.rs`.                                      |
| Control plane: actions | `studio_offers` (offer with checked fixtures), `revision_contents` (pages, trees, storage, required record operations from the built artifact), `studio_review` (facts and diff), `publication_binding` (derive and diff the binding), `publication_requests` (ask, list, approve, refuse), `publication_status` (Studio state), `studio_catalog` (features, preview package), `studio_rollbacks`, `installation_history`, `installation_rules` (split out of `installations.rs`). Refusals are `Refusal` errors: 409 `{message, code, details}`. |
| Control plane: API     | Studio session: `GET /api/v1/studio/features`, `GET …/offers/{id}/preview`, `POST …/offers/{id}/publication {bindingDigest}`, `GET …/publications/{id}`, `POST …/features/{slug}/rollback {targetArtifactDigest, expectedArtifactDigest}`. CLI token: `POST …/environments/{env}/studio-offers`, `GET …/publication-requests`, `POST …/publication-requests/{id}/approve {artifactDigest, bindingDigest}`, `POST …/{id}/refuse {reason}`.                                                                                                         |
| Server SDK relay       | `studio-publishing.ts`: the five operations above, exact digest-only JSON bodies (≤ 1 KiB), response caps (preview 768 KiB, features 128 KiB, others 16 KiB), each answer checked against the asked id and the host's own tenant; 409 refusals pass through as `{code, message, details}`.                                                                                                                                                                                                                                                        |
| React SDK              | `EachformPage` takes a `client`; `preview-pages.ts` (entry point `@eachform/react/preview`): `PreviewRecordStore` (in-memory copy), `previewPagePanel`, `createPreviewPageClient` (never calls `fetch`), `previewAudience`.                                                                                                                                                                                                                                                                                                                       |
| CLI                    | `eachform studio offer`, `eachform publication list / approve / refuse` (`publication-commands.ts`); `cli.ts` lost its usage text (`usage.ts`) and flag helpers (`flags.ts`).                                                                                                                                                                                                                                                                                                                                                                     |
| FieldOps (host)        | Studio page: `studio-publishing.tsx` (features, state, history, restore; rendered inside the connected workspace), `studio-preview.tsx` (sample users, pages, preview writes), `studio-review.tsx`, `studio-request.ts` (shared relay client); `src/ui/studio-review-text.ts` (product language).                                                                                                                                                                                                                                                 |

### Binding

The canonical document a request carries (digest = SHA-256 of its canonical JSON), re-derived on
every request and approval:

```json
{
  "binding": 1,
  "kind": "publish",
  "environment": "<environment uuid>",
  "tenant": "tenant-a",
  "feature": "equipment-management",
  "version": "1.1.0",
  "offer": "<offer uuid>",
  "build": "<build run uuid>",
  "artifact": "sha256:…",
  "manifest": "sha256:9c898cdd…",
  "source": "sha256:…",
  "report": "sha256:…",
  "contract": "sha256:…",
  "catalog": null,
  "fixtures": "sha256:…",
  "grants": {
    "permissions": ["jobs.read"],
    "collections": ["equipment"],
    "collectionOperations": { "equipment": ["create", "list", "read", "update"] }
  },
  "base": { "artifact": "sha256:…", "state": "enabled" }
}
```

Deriving it also requires: the offer is not superseded (`stale_build`), the environment's active
contract is the one the artifact was built against (`stale_contract`), the artifact fits it, and
its storage is a compatible successor of every storage in the tenant's history
(`incompatible_storage`). Approval re-derives and compares; any difference marks the request
`stale` and answers `stale_approval` naming the changed members.

### State machine (what Studio shows)

```
            ask (binding digest equal)            approve (digests equal, binding re-derived equal)
  (none) ───────────────────────────► awaiting_approval ─────────────────────────────► approved
                                        │   │   │                                         │
                    refuse (reason) ◄───┘   │   └──► superseded (a newer ask)             │
                                            └──────► stale (binding changed at approval;  │
                                                     an open request when a rollback runs)│
  Studio view of approved:  deploying ──(runtime ack: observed artifact = bound, generation ≥
                            the one carrying the decision)──► active
                            deploying ──(a runtime of the environment reports an error after
                            the decision)──► failed;   any later approved change ──► replaced
```

Rollback creates an `approved` request of kind `rollback` directly (policy: a revision already
approved for this tenant, still approved, contract-compatible and storage-compatible with all
history) and runs the same deploying → active path.

## Revisions and digests

Three revisions of the provider feature `equipment-management`, one storage identity:

| Version | Plan                                                            | Plan manifest digest                                                      | Change                                                                                                                                    |
| ------- | --------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1.0.0   | `eachform/plans/equipment-management.plan.json` (slice 1)       | `sha256:8dd766649bf079cc761960dfad8a7b0789974230b87ea8e5d5e0e5c6eb7bdffe` | baseline                                                                                                                                  |
| 1.1.0   | `eachform/plans/revisions/equipment-management-1.1.0.plan.json` | `sha256:9c898cdd676e2f379c1d05aa31f5d133f80f4262129c09534e9883b088bcca12` | attention page renamed "Equipment to service" (title and menu); its list shows a Status badge; storage unchanged (compatible both ways)   |
| 2.0.0   | `eachform/plans/revisions/equipment-management-2.0.0.plan.json` | `sha256:df0cc6f9586911e294b009c1a51d26a1849e34f7578ad1add95d748377317771` | `equipment` collection version 2 with optional `location`; Location column and form fields (a rollback below 2.0.0 is refused afterwards) |

Plans built against `fieldservice.catalog.json` (`sha256:8788e440…` of the file) and the
committed contract. Artifact digests differ per run (the descriptor names the build run). The
preview fixtures (`eachform/previews/equipment-management.preview.json`: two sample jobs, three
sample equipment records, three sample users) are stored as the canonical checked document;
`eachform studio offer` prints its digest.

## Demo

```sh
mise run infra:up && mise run e2e:managed src/studio-publish.e2e.ts   # the whole flow, scripted
```

By hand on a managed stack (management, build worker, runtime, app with `EACHFORM_STUDIO_URL` and
`EACHFORM_STUDIO_BROKER_TOKEN`, broker issued and tenants opted in on the Console's credentials
and environment pages):

1. Engineer: `eachform plan build <plan> --catalog … --contract … --out <dir>`,
   `eachform feature push <dir> --app fieldservice`, `eachform build start … --wait` for each
   revision; publisher approves and installs 1.0.0 for `tenant-a`
   (`--grant jobs.read --collection equipment --operations equipment=create,list,read,update`).
2. Engineer: `eachform studio offer <build-id> --app fieldservice --env development --digest
   <artifact> --fixtures eachform/previews/equipment-management.preview.json` for 1.1.0 and
   2.0.0.
3. Acme admin (`admin@acme.test`): `/studio` → **Preview 1.1.0**: the job's sample equipment;
   add one (only in the preview); **Equipment to service**; "See it as" a technician or a
   supervisor at another organization (blocked, with the reason); **What changes**; **Request
   publication of 1.1.0**.
4. Publisher: `eachform publication list --app fieldservice --env development`, then
   `eachform publication approve <id> --app … --env … --digest <artifact> --binding <binding>`.
5. Studio shows "Approved, deploying", then "Active"; the supervisor's menu says "Equipment to
   service".
6. Studio: **Restore 1.0.0** (new generation, records kept). Publish 2.0.0 the same way; **Restore
   1.0.0** is then refused with the reason.

## One-time changes

- Host (FieldOps): the Studio page's publishing section and its relay operations (the relay
  route is unchanged: `app/api/eachform/studio/[...operation]/route.ts` already forwards every
  segment to `createStudioHandlers`); the preview fixtures file; the two revision plans.
- Control plane: the migration; routes; `Refusal` error renderer for `/api/` paths.
- Policy: rollback needs no provider approval within the tenant's own approved history.

## Commits

On `wp/m3-studio-publish` (from `d257768`), oldest first:

| Commit    | What                                                                           |
| --------- | ------------------------------------------------------------------------------ |
| `8a196eb` | refactor(cli): usage text and flag helpers out of `cli.ts` (pure move)         |
| `a55bedf` | refactor(management): installation rules out of `installations.rs` (pure move) |
| `7d5e083` | Control plane: migration, models, binding, requests, status, rollback actions  |
| `bb69fa0` | Control plane: Studio publishing and provider approval routes, tests           |
| `e610bd2` | Server SDK: the Studio relay's publishing operations                           |
| `c28e06c` | React SDK: `@eachform/react/preview` (pages over synthetic data)               |
| `ba18b16` | CLI: `studio offer`, `publication list/approve/refuse`                         |
| `87b5b9d` | Fixtures: Equipment Management 1.1.0 and 2.0.0, preview data                   |
| `8c6608e` | FieldOps Studio: preview, review, request, state, restore                      |
| `ee47ba3` | E2E: `studio-publish.e2e.ts` on the managed stack                              |

## Verification (exact commands, exit status)

Run strictly one after another (infra up). Logs under the agent's scratchpad.

| Command                                                       | Exit | Result                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise run e2e:managed src/studio-publish.e2e.ts` (1st)        | 1    | 7 passed, 1 failed: `getByText('Final access…').first()` matched a hidden `<li>` inside `<details>`; fixed with `{ exact: true }`                                                                                                                                                                                           |
| `mise run e2e:managed src/studio-publish.e2e.ts` (2nd)        | 0    | 8 passed                                                                                                                                                                                                                                                                                                                    |
| `mise x -- cargo clippy -p management --all-targets --locked` | 0    | after fixing `result_unit_err` (`schema_errors` returns `Option`), `question_mark`, `new_ret_no_self` (`Refusal::plain`), `large_futures` (`Box::pin` the approval) and test `unwrap`s (`#![allow(clippy::unwrap_used)]` as in `studio_drafts.rs`)                                                                          |
| `mise run --continue-on-error check` (1st)                    | 1    | `ts:fmt` on the two untracked plan docs only; `ts:test` `bundle.test.ts > stays small`: `expected 63239 to be less than 61440`. Fixed: the preview client is its own entry point `@eachform/react/preview`, out of the slot/page bundle                                                                                     |
| `mise run --continue-on-error check` (2nd)                    | 1    | `ts:fmt` on the two plan docs only; `repo:lint`: `typos` flagged the abbreviation of check constraints in this file (reworded; `mise run repo:lint` then exit 0)                                                                                                                                                            |
| `mise run management:test`                                    | 0    | 154 tests run: 154 passed                                                                                                                                                                                                                                                                                                   |
| `mise run refapp:test`                                        | 0    | 17 files, 122 tests passed                                                                                                                                                                                                                                                                                                  |
| `mise run e2e`                                                | 0    | 10 files, 77 tests passed                                                                                                                                                                                                                                                                                                   |
| `mise run e2e:managed` (1st)                                  | 1    | 35 passed, 1 failed: `studio.e2e.ts` org switch, `strict mode violation: getByText('Your organization has not been enabled for Studio.') resolved to 2 elements` (the publishing section repeated the workspace's error). Fixed: publishing renders inside the connected workspace and hands `studio_context_changed` to it |
| `mise run e2e:managed` (2nd)                                  | 1    | 34 passed, 2 failed in `phase3.e2e.ts`: b `rest: 503 {"error":"completion_unavailable",…}` during activation under load, and c (a checklist item not checked after rollback). No code changed before the 3rd run                                                                                                            |
| `mise run e2e:managed` (3rd)                                  | 0    | 5 files, 36 tests passed (includes `studio-publish.e2e.ts`)                                                                                                                                                                                                                                                                 |
| `mise run onboarding:smoke`                                   | 0    | prepared mode, 7 smoke checks, 8 negative checks                                                                                                                                                                                                                                                                            |
| `mise run --continue-on-error check` (final)                  | 1    | only `ts:fmt`, on `docs/eachform-self-service-implementation-plan.md` and `docs/plans/Final-implementation-plan-review.md` (untracked, not formatted by this slice); `ts:test` 3253 passed, `rust:test` 378 passed, all else passed                                                                                         |

## Open items

- **Catalog effective roles.** The catalog's access classes name roles, but the host's
  `custom.page` rule and role mapping are not in it: Studio states page audience only and says
  that FieldOps decides on every request.
- **Self-contained plan schema.** The revision plans repeat the whole 1.0.0 plan; there is no
  plan "extends" or diff format yet.
- **Catalog digest.** `studio offer --catalog-digest` is optional and not checked against the
  plan the bundle was built from (plans pin the catalog themselves, but the build does not record
  it); bind it once the build records the catalog.
- **Console.** Approval is CLI/API only; a Console review page for publication requests (and a
  declarative draft preview) is not built.
- **`failed`** is environment-wide (any runtime error after the decision), not per installation.
- **Next M3 slice:** coordinated activation and emergency suspension for the Installation
  Compliance guard.
