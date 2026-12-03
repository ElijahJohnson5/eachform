# Phase 2 gate report

**Date:** 2026-12-03 · **Commit:** `main` at the `phase2-gate` tag · **Spec:** §4.5, §5.4, §5.5, §12,
§14 Phase 2 · **Plan:** [phase2-plan.md](../plans/phase2-plan.md)

**Recommendation: pass the Phase 2 gate.** A manually built bundle with UI, data and a guard works
end to end. Its inspection checklist form is stored in feature storage, submits through a
host-authorized action, and the guard still decides from host records only. The cross-tenant and
hostile-input tests pass. The independent security review's findings are fixed, and their proofs
of concept run as regression tests.

## 1. Exit criterion

| Criterion (§14 Phase 2)                                | Result | Evidence                                                                                                                                                                                                 |
| ------------------------------------------------------ | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Manual bundle with UI, data and guard works end to end | Pass   | `tests/e2e/src/checklist.e2e.ts` (11 browser tests) and `phase2.e2e.ts` (7 against the real runtime binary). 43/43 e2e both with the runtime binary and in compose mode                                  |
| Cross-tenant tests pass                                | Pass   | Storage isolation suite on all four adapters (`storage:test` 205); tenant B and unassigned technicians get no panel and no write; records need host `records.authorize` and an explicit collection grant |
| Hostile-input tests pass                               | Pass   | Independent review (P2-R): 9 findings, all fixed in H6; every PoC is a regression test ([security-review.md](security-review.md))                                                                        |

The e2e flow covers:

- a technician fills in and submits the checklist using only the keyboard;
- the answers are stored, and the host checklist record is written through `jobs.recordInspection`;
- a 409 on a concurrent edit, and a 422 field error with focus moved to the field;
- a lost answer replayed with the same idempotency key runs the action once;
- a planted "all true" record without the action is still denied by the real guard;
- tenant B is unaffected;
- with the runtime down, the panel is absent and completion fails closed.

## 2. How to reproduce

```sh
mise run check                                   # TS 2452 pass, Rust 243 + 44 protocol-features
mise run infra:up && mise run storage:redis:up
mise run storage:test                            # 205: conformance + isolation on Postgres, Redis, SQLite, memory
mise run refapp:test                             # 107
mise run management:test && mise run tls:check   # 28, 11
mise run e2e                                     # 43 (runtime binary)
mise run runtime:image && E2E_RUNTIME=compose mise run e2e   # 43 (runtime container)
mise run bench:guard-e2e                         # latency, see §4
```

## 3. What was built

| Package   | Result                                                                                                                                                                                                                        |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DX1       | SDK developer experience: self-warming client, signing fake runtime, protocol schema refs, host object in resolvers, problem details, server-component slots; reference-app glue 349 → 203 lines                              |
| P2-P      | Canonical documents: feature-storage, feature-record, ui-tree forms/fields/lists/buttons and record sources, submit request/response/problem, action audit events, compatibility checks                                       |
| P2-S      | Feature storage in the server SDK behind adapters (ADR-0011): Postgres, Redis, SQLite, memory; conformance suite                                                                                                              |
| P2-A      | Host actions (authorize, idempotency, audit), slot allowlists, record sources, same-origin submit route                                                                                                                       |
| P2-U      | React forms, fields, lists and buttons, with submit/409/422 states and keyboard/screen-reader tests                                                                                                                           |
| P2-C      | Runtime verification of Phase 2 bundles and resolutions; end-to-end latency benchmark                                                                                                                                         |
| P2-I      | Alignment on one canonical protocol: a single resolve-slot endpoint, canonical browser shapes, drafts removed                                                                                                                 |
| P2-E      | Inspection checklist in the reference app; exit-gate e2e; integration effort                                                                                                                                                  |
| P2-R / H6 | Independent review and fixes: no regex keywords in record schemas, host record authorization and explicit collection grants (ADR-0012), outcome-unknown idempotency, expiry and quotas, submit audits, Redis/SQLite hardening |

## 4. Measurements

**Integration effort** ([integration-report.md](integration-report.md)):

- **Phase 2 (Tier 2, "one action and persisted feature form"):** +57 handwritten glue lines,
  roughly storage 19, the action ~30 (mostly schemas), slot and submit ~8. Wiring ADR-0012 later
  added a few lines (the records hook and the grant).
- **No new infrastructure:** one migration in the existing database, the SDK's DDL verbatim.
- **Totals:** glue is now about 258 production code lines. Host business logic is 616, mostly the
  app's own evidence features.

**End-to-end guard latency** ([latency.md](latency.md)): SDK → signed HTTP → runtime → sandbox →
response MAC, on a quiet machine (WSL2, Ryzen 7 9800X3D, release runtime on loopback).

| Scenario         | p50 (ms) | p95 (ms) | p99 (ms) |
| ---------------- | -------- | -------- | -------- |
| 1 guard, 50 rps  | 1.77     | 2.49     | 3.13     |
| 3 guards, 50 rps | 2.88     | 3.53     | 4.31     |

- That is 3–4% of the 100 ms per-hook budget. About 0.8–0.9 ms of each call is outside the sandbox,
  almost all in the SDK.
- **Overload:** under heavy machine load, some calls timed out. All of them failed closed.

## 5. Decisions taken in Phase 2

| Decision                                                                                                                    | Recorded in               |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| Feature storage lives in the server SDK behind vendor-supplied adapters; the runtime stays stateless                        | ADR-0011                  |
| Record access needs a host `records.authorize` hook per slot; collections are granted explicitly per installation           | ADR-0012                  |
| No regex keywords in record schemas (ReDoS)                                                                                 | ADR-0012, protocol README |
| One resolve-slot endpoint carries record reads, collections, forms and actions; P2-P's canonical shapes on the browser side | protocol README           |
| The SDK warms its runtime client; a one-time wait of at most 1 s sits outside the 100 ms budget                             | ADR-0006                  |
| Runtime outage: fail closed for all tenants now; a signed installation index in Phase 3                                     | ADR-0008                  |

## 6. Open items

| Item                                                                                                           | Next step                                           |
| -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Record write and host action are not atomic; feature data is user-controlled for anyone `authorize` allows     | Documented; acceptable (data is non-authoritative)  |
| Submitted strings over 500 characters get a protocol-level 400 rather than a field-level 422                   | Keep the limit; the UI caps inputs                  |
| Allowlisting an action adds its permission to the slot, which changes the contract and needs a versioning rule | Phase 4 compatibility work                          |
| No server-side, audited records API for hosts; `postgresStore` needs the pool at construction                  | SDK follow-up                                       |
| Laravel Rust's `ring` TLS gap (no ML-KEM/ML-DSA on the management DB pool)                                     | Upstream issue at github.com/laravel/rust-framework |
| Timing-sensitive tests flake under heavy machine load (several parallel agents)                                | Make them deterministic before CI on GitHub         |
| Runtime config pins can't be committed because guard builds aren't reproducible                                | Phase 3 build worker                                |
| CI has never run on GitHub                                                                                     | When a remote is created                            |
