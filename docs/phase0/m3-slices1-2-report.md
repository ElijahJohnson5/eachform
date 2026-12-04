# M3 slices 1 and 2: managed Level 2 publication and a reusable action sequence

Branch `wp/m3-managed-actions`, based on the unmerged M2 branch at `59ac599`. Not merged or pushed.
Details: [slice 1](m3-slice1-managed-equipment.md) (ADR-0017), [slice 2](m3-slice2-issue-resolution.md)
(ADR-0018).

## Commits

| Commit    | What                                                                                   |
| --------- | -------------------------------------------------------------------------------------- |
| `4b418bb` | Protocol: collection operation grants in installation snapshots; declarative bundles   |
| `d032bb0` | Build worker: declarative bundles pass through verified and unchanged                  |
| `7eb673f` | Runtime: snapshot operation grants enforced in managed mode                            |
| `2f1901b` | Management: per-installation collection operations stored and signed                   |
| `b3a63e0` | CLI: push declarative bundles, `install --operations`                                  |
| `dabddfb` | E2E: Equipment Management through the managed path                                     |
| `39360ff` | Docs: ADR-0017, slice 1 — **checkpoint 1**                                             |
| `1caba84` | CLAUDE.md: guideline to keep files under about 500 lines                               |
| `f13b2d8` | Protocol: page form step sequences, transition operation                               |
| `05a5585` | Runtime: steps verified against grants and the contract                                |
| `877a4e4` | SDK: journaled, idempotent step execution; React resume                                |
| `0f70a82` | CLI: action views                                                                      |
| `ea21660` | Management: transition operation                                                       |
| `2117742` | FieldOps (one-time): `jobs.addInternalNote`, transition rule on the job-anchored class |
| `46cc3b3` | Fixture: issue resolution with a note (plan + install entry)                           |
| `1b2d46e` | E2E: issue resolution through managed FieldOps                                         |
| `0970d29` | Docs: ADR-0018, slice 2 — **checkpoint 2**                                             |

## One-time host, control-plane and policy changes

- Control plane: forward-only migration adding `installations.collection_operations` (existing
  installations grant no record operations); the install API and CLI take explicit operations.
- FieldOps: the generic `jobs.addInternalNote` action (job notes table, `jobs.notes.write`
  permission, host job authorization, idempotent, audited), listed on `custom.page` and in the
  catalog; the job-anchored access class gains a `transition` rule for supervisors and admins on
  any job they can access, completed or not. `update` stays refused on completed jobs.
- Per feature: zero host code. Each installation needs its grants and operations.

## Gates on `0970d29`

| Command                                                                            | Exit | Result                                                                                         |
| ---------------------------------------------------------------------------------- | ---- | ---------------------------------------------------------------------------------------------- |
| Clean clone, `pnpm install --frozen-lockfile`, protocol generate, `mise run check` | 0    | No generate diff. ts:test 3234 / 109 skipped, rust:test 378 / 12 skipped, protocol features 67 |
| `mise run onboarding:smoke`                                                        | 0    | Passed                                                                                         |
| `mise run refapp:test`                                                             | 0    | 119/119                                                                                        |
| `mise run management:test`                                                         | 0    | 148/148                                                                                        |
| `mise run e2e`                                                                     | 0    | 10 files, 77 tests                                                                             |
| `mise run e2e:managed`                                                             | 0    | 4 files, 28 tests, first attempt                                                               |

## Demo

Managed (what the e2e does): `eachform plan build` the plan, `contracts push`/`activate`,
`feature push`, `build start --wait`, `release approve` (prints the manifest digest), `install …
--collection … --operations …`. Then as `supervisor@acme.test`: add and edit equipment; complete a
job, open one of its issues from "Issue queue" and resolve it with a note. The issue becomes
resolved and the job shows one internal note; editing the issue or the job's equipment stays
refused. As `tech1@acme.test` or a tenant-b supervisor, the pages and writes are not found.

## Still open

- Carried forward from the authoring experiment: catalog effective roles, a self-contained plan
  schema, the catalog stating its own digest.
- No operator view of `unresolved` executions (journal expires after 30 days); the React form
  shows the problem but not the per-step list; one action per sequence exercised end to end.
- Management web UI neither shows nor sets record operations; no uninstall (withdrawal is
  `disable`); declarative drafts have no preview; a bundle cannot hold both a plan and guards.
- Unassisted onboarding trial still pending.
