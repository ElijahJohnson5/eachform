# Phase 1 gate report

**Date:** 2026-12-02 · **Commit:** `main` at the `phase1-gate` tag · **Spec:** §14 Phase 1, §4.4, §12
**Plan:** [phase1-plan.md](../plans/phase1-plan.md)

**Recommendation: pass the Phase 1 gate.** A handwritten feature changes behaviour for tenant A
only. Tenant B is unaffected, and a direct API call cannot bypass the guard. All seven exit-gate
items pass end to end, against both the real runtime binary and the container, with Postgres and
Chromium. The independent boundary review's findings are fixed, and their proofs of concept run as
regression tests. The main open items are developer experience (glue code is about 3.5× over the
spec's aspiration) and two upstream or protocol follow-ups (§6).

## 1. Exit criteria (§14 Phase 1)

| Criterion                                 | Result | Evidence                                                                                                                                        |
| ----------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Handwritten feature affects tenant A only | Pass   | `tests/e2e`: tenant A blocked on server action, REST and batch until 3 verified photos + checklist + approval; 500000 completes, 500001 blocked |
| Tenant B unaffected                       | Pass   | Same job shapes complete on all three paths; the slot returns no panels                                                                         |
| Direct API enforced                       | Pass   | REST and batch hit the guard inside the locked completion transaction (422 with reasons, 503 when unavailable)                                  |
| Local setup documented                    | Pass   | `apps/reference-field-service/README.md`, `docs/quickstart.md`, `infra/README.md`, `infra/runtime/README.md`                                    |

The full list from the plan:

1. Missing evidence is blocked on all paths.
2. Full evidence completes.
3. Tenant B is unaffected.
4. The panel shows host data with no cross-tenant or visibility leaks.
5. A stopped runtime, a wrong key or a hung runtime fails closed.
6. The browser never reaches the runtime, and CSRF, origin and session checks are enforced.
7. A non-supervisor cannot approve.

All seven pass: e2e 25/25 against the binary and 25/25 against the container on the final tree.

## 2. How to reproduce

```sh
mise install && mise run bootstrap
mise run check                     # TS 1451 pass, Rust 219 pass (skips are review PoCs or need infra)
mise run infra:up                  # Postgres is TLS 1.3 only
mise run tls:check                 # 11/11: TLS 1.3 + X25519MLKEM768, TLS 1.2/classical/plaintext refused
mise run management:test           # 28/28
mise run refapp:test               # 81/81
mise run e2e:browsers && mise run e2e                                  # 25/25, runtime binary
mise run runtime:image && E2E_RUNTIME=compose mise run e2e             # 25/25, runtime container
```

## 3. What was built

| Work package | Result                                                                                                                                             |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1-A         | Ordinary Next.js field-service app with one authoritative `completeJob` behind UI, REST and batch; baseline tag `ref-app-baseline`                 |
| P1-P         | Canonical slot, ui-tree, local-installation-config and runtime-health documents, plus signed-request reference implementations with shared vectors |
| P1-B / B2    | `@adaptive/server`: registration (JSON Schema or Zod), contract export, fail-closed `evaluateGuard`, same-origin slot route                        |
| P1-C / C2    | Runtime sidecar: signed private API, local installations verified by digest, hardened container                                                    |
| P1-D / D2    | `@adaptive/react`: validated renderer for the UI subset, per-panel error boundaries, conformance against shared fixtures, bundle guard             |
| P1-E         | Integration plus exit-gate e2e suite and CI job; integration-effort report                                                                         |
| P1-R         | Independent boundary review (14 findings)                                                                                                          |
| H4a / H4b    | Response MAC and slot-route fixes; runtime availability, replay and config-loading fixes                                                           |
| H5           | TLS 1.3 with post-quantum key exchange wherever TLS is used                                                                                        |

## 4. Measurements

**Integration effort** (from [integration-report.md](integration-report.md), against
`ref-app-baseline`):

| Category                                    | Code lines | Spec aspiration (§4.4) |
| ------------------------------------------- | ---------- | ---------------------- |
| Adaptive glue (handwritten production code) | 346        | < 100                  |
| Host business logic (evidence records)      | 335        | not counted            |

The glue figure is about 3.5× the aspiration. The integration agent estimates 150–180 lines once
the SDK friction is addressed (§6). The timings came from an AI agent with the repo in context,
not a fresh developer, so they are weak evidence. The external-developer measurement belongs to
Phase 6.

**Guard latency:** the sandbox benchmark from the Phase 0 hardened tree still applies (1 guard p99
1.52 ms, 3 guards p99 3.47 ms, WSL2). **End-to-end latency through the SDK, the signed HTTP call,
the response MAC and the sandbox has not been benchmarked yet.** The e2e suite only shows it fits
the 100 ms budget once the client is warm. The first call in a fresh process takes about 150 ms
(friction F1).

## 5. Decisions taken in Phase 1

| Decision                                                                                                                             | Recorded in               |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------- |
| Reference app on Next.js; SDK-to-runtime over HMAC-signed HTTP; minimal declarative UI subset; local installation file until Phase 3 | phase1-plan.md            |
| Cryptography: no RSA/ECC in our protocols; symmetric MACs; SLH-DSA (ML-DSA fallback) signatures; TLS 1.3 only with ML-KEM hybrid     | ADR-0010                  |
| Runtime responses authenticated by an HKDF-derived HMAC response MAC, not mTLS                                                       | ADR-0010, protocol README |
| Runtime outage: fail closed for all tenants now; Phase 3 adds a signed installation index so tenants without guards proceed          | ADR-0008                  |
| Denied completion is REST 422 with reasons; no decision is 503                                                                       | integration-report.md     |
| Slot resources allowlisted on the host; explicit allowed origins                                                                     | server SDK README         |

## 6. Open items

| Item                                                                                                                                                                                                                  | Next step                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| SDK friction: cold first call (F1); no exported test helpers; external `$ref`s in the reference hook schema; error-mapping boilerplate; host actor not passed to resolvers; Turbopack and the source export condition | SDK developer-experience package at the start of Phase 2                               |
| Laravel Rust 0.1.4 pins its sqlx pool and AWS clients to rustls with `ring`: no ML-KEM, no ML-DSA certificate verification, no TLS version setting                                                                    | Upstream issue at github.com/laravel/rust-framework; a test pins the current behaviour |
| Protocol follow-ups from H4b: optional `manifestDigest`/`contractDigest` in the local config, document the 421 and the start-time floor, consider a shorter skew window                                               | Phase 2 protocol work package                                                          |
| End-to-end guard latency over the private API not benchmarked                                                                                                                                                         | Add to `bench` before Phase 2 performance claims                                       |
| Guard wasm builds are not reproducible (extism-js/Wizer)                                                                                                                                                              | Phase 3 build worker                                                                   |
| The CI `e2e`, `management` and `reference-app` jobs have not run on GitHub (no remote yet)                                                                                                                            | Create the remote and run CI                                                           |
| Still-open spec questions: lease mechanics, kill-switch authority, protocol minor version, author/publisher separation                                                                                                | Before Phase 3                                                                         |
