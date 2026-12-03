# Phase 1 plan: reference app and first integration

**Status:** complete; gate report: [phase1/gate-report.md](../phase1/gate-report.md) · **Date:** 2026-12-02 · **Spec:** §1, §4, §5.2, §8, §12, §14 Phase 1 ·
**Builds on:** `phase0-hardened`

**Exit gate (§14):** a handwritten feature changes behaviour for tenant A only, tenant B is
unaffected, a direct API call can't bypass the guard, and local setup is documented.

## Decisions for this phase

| Topic                     | Decision                                                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Reference app             | **Next.js** full-stack (App Router, route handlers, server actions), Postgres, deliberately ordinary. Built and tagged as a baseline **before** any SDK work |
| SDK ↔ runtime             | HTTP/JSON on loopback or a private network; HMAC-SHA256 signed requests with timestamp + nonce (anti-replay). mTLS later                                     |
| UI in Phase 1             | Minimal declarative subset (stack, text, badge, alert, keyValue, when) rendered through host component mappings. Forms and actions in Phase 2                |
| Installations in Phase 1  | Local file (`adaptive.local.json`) read by the runtime. Signed snapshots from the control plane arrive in Phase 3                                            |
| Guard semantics           | ADR-0006 gate decisions: every guard required, 100 ms per hook, context-authoritative actor, hook input validated on both sides                              |
| Same-origin browser route | Server SDK ships a framework-neutral `(Request) => Promise<Response>` handler. Next.js mounts it in a route handler                                          |

Draft shapes the parallel agents share: [phase1-shared-contracts.md](phase1-shared-contracts.md).

## Wave 1 (parallel)

| WP   | Owns                                                                         | Delivers                                                                                                                                                                                                   |
| ---- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P1-A | `apps/reference-field-service/**`, its Postgres role/DB in `infra/`          | Ordinary Next.js field-service app: tenants, users, roles, jobs, photo evidence, authoritative `completeJob` used by UI, REST API and a batch script; tests; **tag `ref-app-baseline`**. No Adaptive code  |
| P1-P | `protocol/**`, `crates/protocol/**`, `packages/protocol/**`                  | Canonical schemas for the runtime API, local installation config, UI tree subset and slot resolution; fixtures in both languages                                                                           |
| P1-B | `packages/server-sdk/**`                                                     | `createAdaptiveServer`, resource/hook registration (JSON Schema + Zod conversion with warnings), contract export, signed runtime client, `evaluateGuard` (fail closed, deadline), same-origin slot handler |
| P1-C | `crates/runtime/**` (new `api`, `installations` modules), `infra/runtime/**` | Runtime HTTP server: signed-request auth, `evaluate-guard`, `resolve-slot`, `health`; local installation loading; hook input validated against the contract; container image                               |
| P1-D | `packages/react-sdk/**`                                                      | `AdaptiveProvider`, `FeatureSlot`, error boundary with diagnostic id, renderer for the UI subset with host component mappings, browser client for the same-origin route                                    |

P1-B, P1-C and P1-D build against the draft contracts. P1-P owns the canonical versions, and
differences are reconciled at merge, as in Phase 0.

## Wave 2 (after Wave 1 merges)

| WP   | Delivers                                                                                                                                                                                                                                                                                                                                                                                         |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| P1-E | Integration into the reference app on top of `ref-app-baseline`. Feature bundle for `installation-compliance` (manifest, guard, read-only inspection panel). Host evidence records (checklist, supervisor approval) as ordinary host tables and endpoints. Compose with the runtime sidecar. E2E tests for the exit gate. Integration-effort measurements (files and lines touched, steps, time) |
| P1-R | Independent review of the host↔runtime boundary (auth, replay, tenant derivation, fail-closed paths), in the same style as WP-B-R                                                                                                                                                                                                                                                                |

## Exit-gate tests (P1-E)

1. Tenant A, commercial job over $5,000 with missing evidence: completion is blocked with the
   reason, through the UI server action, the REST API **and** the batch script.
2. Tenant A with full evidence: completion succeeds.
3. Tenant B, same job shape: completion succeeds and the slot renders nothing.
4. Tenant A's job page shows the inspection panel with host data from the `jobs.get` resource.
5. Runtime unreachable or bad signature: tenant A's guarded completion fails closed.
6. The browser cannot reach the runtime directly. Slot context is not trusted: the tenant and
   actor come from the session.
7. `mise run check` plus a new CI `e2e` job (compose: Postgres, runtime, reference app).

## Open question

- **Runtime outage and tenants without installations (decided 2026-12-02).** If the runtime is
  unreachable, the host can't know whether tenant B has guards, so Phase 1 fails closed for every
  tenant on a guarded hook. Decision: in Phase 3 the server SDK keeps a **signed, cached
  installation index** issued by the control plane: per environment, which tenants have guards on
  which hooks, with a generation and expiry, signed with SLH-DSA per ADR-0010. While the runtime is
  down, a tenant the index proves has no guard for the hook proceeds. Tenants with guards still
  fail closed, and a missing, expired or unverifiable index means fail closed for everyone. Until
  then, fail closed for all tenants. Recorded in ADR-0008.
