# Phase 2 plan: feature storage, actions and the full UI renderer

**Status:** complete; gate report: [phase2/gate-report.md](../phase2/gate-report.md) · **Date:** 2026-12-02 ·
**Spec:** §4.2, §4.5, §5.4, §5.5, §8, §11, §12, §14 Phase 2 · **Builds on:** `phase1-gate`

> **Updated:** feature storage lives in the server SDK behind pluggable adapters ([ADR-0011](../adr/0011-feature-storage-behind-sdk-adapters.md)); the runtime stays stateless.

**Exit gate (§14):** a manually built bundle with UI, data and a guard works end to end. The
cross-tenant and hostile-runtime tests pass.

For the reference demo, this means the `installation-compliance` feature stores its inspection
checklist answers in **feature storage**. The technician fills in a native **form** in the job
sidebar. Submitting it calls a host-authorized **action** that records a verified checklist
completion in the host's own tables. The guard keeps deciding from host records only (spec §12:
extension-owned drafts can never decide authority). Tenant B is unaffected throughout.

## Decisions for this phase

| Topic             | Decision                                                                                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Feature storage   | **In the server SDK behind a pluggable adapter** (ADR-0011): vendors pass their own Postgres pool, Redis client or SQLite file; built-in Postgres, Redis, SQLite and in-memory adapters plus a conformance suite. The runtime sidecar stays stateless                     |
| Storage model     | Runtime-owned, tenant-scoped collections with a JSON Schema per collection; get/list/create/update with bounded pages and optimistic versions; explicit grants; no raw SQL; additive schema changes only; data persists across feature revisions and rollback (spec §5.4) |
| Who calls storage | Only the server SDK, on the host's same-origin route after the host's own authorization. Keys come from trusted context only. Guards never read storage                                                                                                                   |
| Actions           | Host-implemented, user-triggered and host-authorized, with CSRF protection, idempotency keys and audit logging (spec §4.5). Features can only trigger actions the slot allowlists. Guards still cannot call actions                                                       |
| UI                | Extend the Phase 1 subset with form, input, checkbox, select, list/table, button/action trigger and the approved attachment-reference control. Same rules: declarative, validated on both sides, no HTML/JS/URLs from data                                                |
| Control plane     | Unchanged in Phase 2: installations stay in the local file. Management screens come in Phase 3 with the registry and signed snapshots                                                                                                                                     |
| GitHub            | Not yet; CI runs locally until the user decides                                                                                                                                                                                                                           |

## Before the work packages

- **DX1** (running) lands first; Phase 2 builds on its SDK API.
- An **end-to-end guard latency benchmark** (SDK → signed HTTP → response MAC → sandbox) to set a
  baseline before storage adds load.

## Work packages

The work packages started from the draft in `phase2-shared-contracts.md` (now superseded); the
integration package P2-I aligned them on the canonical protocol (`protocol/README.md`).

| WP   | Owns                                 | Delivers                                                                                                                                                                                                                  |
| ---- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P2-P | `protocol/**`, protocol packages     | Canonical documents for collections (manifest `storage`), record requests and responses, action invocations, extended ui-tree nodes; Phase 1 protocol follow-ups (config digest pinning, 421 and start floor)             |
| P2-S | `packages/server-sdk` storage module | Storage layer and adapters (Postgres, Redis, SQLite, in-memory) with a conformance suite: tenant-scoped keys, schema validation, optimistic versions, bounded pages and declared indexes, grants, additive schema changes |
| P2-A | `packages/server-sdk`                | Action primitive and slot-route extension for record reads/writes and action triggers, with authorization, idempotency and audit hooks                                                                                    |
| P2-U | `packages/react-sdk`                 | Form and data components, action triggers, loading/error states, accessibility and keyboard tests, conformance against shared fixtures                                                                                    |
| P2-E | reference app, feature bundle, e2e   | Inspection checklist form backed by feature storage, `jobs.recordInspection` host action, guard unchanged; exit-gate e2e                                                                                                  |
| P2-R | review only                          | Independent cross-tenant and hostile-runtime review of storage and actions (proof-of-concept tests, as in Phases 0 and 1)                                                                                                 |
