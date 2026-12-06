# Architecture decision records

Copy [`0000-template.md`](0000-template.md) for a new record. Status is `tentative` until a test,
spike or work package verifies the decision. After that it is `accepted`, or `superseded by
ADR-XXXX`. Each record has a **Verification** section that names what will confirm or refute it.

| ADR                                                               | Decision                                                                                                 | Status                                             |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| [0001](0001-shared-core-over-customer-forks.md)                   | One shared core; customer-specific behavior ships as per-tenant feature installations, not forks         | tentative                                          |
| [0002](0002-management-on-laravel-rust.md)                        | Management on Laravel Rust (beta): scaffold, verified capabilities, gaps                                 | tentative                                          |
| [0003](0003-local-data-plane-runtime-sidecar.md)                  | Customer-adjacent Rust runtime sidecar on a private network; no synchronous control-plane calls          | tentative                                          |
| [0004](0004-guard-abi.md)                                         | Guard ABI between TS guest (WASM) and Rust host                                                          | tentative                                          |
| [0005](0005-protocol-versioning.md)                               | Protocol schemas, canonical JSON, digests and versioning                                                 | tentative                                          |
| [0006](0006-pure-synchronous-guard-hooks.md)                      | Pure synchronous guards (deny wins, fail closed) instead of workflow or mutation hooks in v0             | tentative                                          |
| [0007](0007-declarative-ui-protocol.md)                           | Declarative UI tree rendered through host component mappings; no feature DOM/JS                          | tentative                                          |
| [0008](0008-versioning-revocation-offline-policy.md)              | Digest-addressed artifacts, monotonic generations, rollback as new generation, 24h lease, kill switch    | tentative                                          |
| [0009](0009-monorepo-tooling.md)                                  | mise + pnpm + Cargo tooling, SeaweedFS instead of MinIO, new `packages/protocol`                         | tentative (per row)                                |
| [0010](0010-cryptography-policy.md)                               | Cryptography policy: post-quantum where possible, no RSA/ECC in our protocols                            | accepted                                           |
| [0011](0011-feature-storage-behind-sdk-adapters.md)               | Feature storage in the server SDK behind pluggable adapters                                              | accepted                                           |
| [0012](0012-record-authorization-and-collection-grants.md)        | Host authorization of every record access, explicit collection grants, per-tenant schema registry        | accepted                                           |
| [0013](0013-eachform-protocol-identifiers.md)                     | Protocol identifiers renamed to Eachform in place, before any release                                    | accepted                                           |
| [0014](0014-development-runtime-kit.md)                           | Local development runtime from a pinned dev kit; explicit trust and startup                              | accepted (internal trial)                          |
| [0015](0015-capability-catalog-plans-and-pages.md)                | Capability Catalog, declarative feature plans lowered to bundles, generic pages and navigation           | accepted (local); managed tentative                |
| [0016](0016-page-record-collections-and-access-classes.md)        | Feature-owned record collections on pages, through host access classes                                   | accepted (local); managed: 0017                    |
| [0017](0017-declarative-bundles-and-snapshot-operation-grants.md) | Declarative bundles through the build worker; record-operation grants in signed snapshots                | accepted (no logic); UI tentative                  |
| [0018](0018-action-sequences-and-transitions.md)                  | Typed action sequences on page forms (journaled, resumable); a narrow `transition` record operation      | accepted (reference slice)                         |
| [0019](0019-static-marketing-site.md)                             | Static Astro marketing site, isolated from the product stack                                             | tentative                                          |
| [0020](0020-studio-preview-publication-and-rollback.md)           | Studio preview on synthetic data, publication requests bound by digest, compatible rollback              | accepted (reference slice)                         |
| [0021](0021-coordinated-guard-activation.md)                      | Coordinated activation, suspension and rollback of a mandatory guard across runtime instances            | accepted (reference slice)                         |
| [0022](0022-plan-built-guards.md)                                 | Deny-only guard rules in feature plans, compiled through the reviewed build                              | accepted (reference slice)                         |
| [0023](0023-conversational-draft-authoring.md)                    | Conversational draft authoring in Studio: declared roles, scoped brief, checked drafts, three adapters   | accepted (scripted); providers tentative           |
| [0024](0024-studio-draft-publication.md)                          | Publishing a Studio draft: tenant-scoped build, draft-bound review, provider approval                    | accepted (reference); parts tentative              |
| [0025](0025-refining-studio-published-revisions.md)               | Refining a Studio-published revision: lineage by installed artifact, verified and re-lowered             | accepted (reference); parts tentative              |
| [0026](0026-mixed-plans-and-provider-evidence.md)                 | One plan for pages and guards; provider evidence gates guard approval; active means enforced             | accepted (reference); parts tentative              |
| [0027](0027-publish-policy-and-auto-publish.md)                   | Publish policy and auto-publish: change facts, a pure evaluator, permit/review/deny under the env lock   | proposed; implemented (E1-a, E1-b)                 |
| [0028](0028-studio-package-and-placement-modes.md)                | `@eachform/studio`: one Studio app as a page or a drawer, one status model, host-decided publishing      | proposed                                           |
| [0029](0029-plan-operations-and-tool-based-authoring.md)          | PlanOp v1: typed edits by stable ID, atomic checked batches, changelog, undo, rebase; evals              | proposed; implemented (E3-a)                       |
| [0030](0030-live-preview.md)                                      | Live read-only draft previews resolved by the host as the admin; drafts in place, tab-local only         | proposed; implemented (E4)                         |
| [0032](0032-cli-project-file-and-command-model.md)                | `eachform.json`, commands by intent, confirm-then-send without copied digests, `EF` codes, one route     | proposed; implemented (E7-b)                       |
| [0033](0033-tenant-owned-features-and-templates.md)               | Tenant-owned features from blank (no base until the first publish) and templates as offers, no forks     | proposed; implemented (E3-c); shim tentative       |
| [0034](0034-local-stack-images.md)                                | Local stack from pinned images: one management image, compose driven by `eachform dev --local`, seeding  | proposed; implemented (E7-c); seeding tentative    |
| [0035](0035-field-kinds.md)                                       | Field kinds (dates, money, long text, references) without `format`, list order, additive choices         | proposed; implemented (E5-1); references tentative |
| [0036](0036-bounded-summary-aggregates.md)                        | Summary views: bounded count/sum aggregates under exactly the list access filter, lower bounds past caps | proposed; implemented (E5-3); caps tentative       |
| [0037](0037-computed-values-and-conditional-ui.md)                | Computed values and conditional fields: one exact evaluator, request day from the host, hidden ignored   | proposed; implemented (E5-4); day zone tentative   |
| [0038](0038-boards-and-moves.md)                                  | Board views: a card's move is a granted transition, re-checked on the stored record; new moves reviewed  | proposed; implemented (E5-2); caps tentative       |

Related: [threat model](../threat-model.md), [proposed quickstart](../quickstart.md).
