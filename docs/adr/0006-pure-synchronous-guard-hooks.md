# ADR-0006: Pure synchronous guard hooks in v0, not arbitrary workflow or mutation

- **Status:** tentative
- **Date:** 2026-12-02
- **Spec refs:** §2, §4.2, §4.3, §5.2, §5.3, §10, §11, §12, §14

## Context

The core bet (§1) is that features can change **existing server-side behavior**, not just add UI.
The simplest useful change is to block an operation the host would otherwise allow. Example: "a
commercial job over $5,000 cannot be completed without evidence."

More powerful hook types are possible: transformations, async event handlers, workflow steps, or
guests that call host actions and write data. Each adds problems we cannot test well yet:
composition and conflict semantics between features, side effects that need outbox, retry,
idempotency and dead-letter handling, and authority over host records. Guard code is untrusted
(§2, §11), even when a trusted author or an AI wrote it.

## Decision

In v0 the only executable hook type is a **pure synchronous guard**:

1. **Signature.** One JSON input envelope goes in, and `{ allowed, reasonCode?, message? }` comes
   out (§5.2). The envelope shape is drafted in `docs/plans/phase0-shared-contracts.md`. WP-C owns
   the canonical schema and WP-B owns the ABI (ADR-0004, pending).
2. **Pure.** During evaluation there are no resource calls, actions, network, filesystem, storage,
   clock, randomness or side effects. The host builds the input snapshot **before** evaluation,
   inside its own transaction, from host-verified records (§4.3). For the same input, a guard
   returns the same output.
3. **Restrict only.** The host's own authorization and invariants run first. A guard can only add
   a denial. It cannot authorize something the host denies, and it cannot change the input or the
   host's result.
4. **Deny wins.** All enabled guards for the hook must allow. Guards run in a stable order
   (sorted by feature id), denial reasons are collected up to a bound, and one installation
   generation is pinned for the whole request (§5.2).
5. **Fail closed.** Traps, timeouts, limit breaches, invalid output, unknown hook contracts and
   unverifiable installation state produce a typed `unavailable` outcome. On a required guard the
   host treats that outcome as a denial, and the runtime never maps it to allowed. An empty
   install set means "allowed" only when the installation state is known. If no guard is
   installed, the host's existing logic runs unchanged.
6. **On the authoritative path.** The host calls `evaluateGuard` inside its authoritative mutation
   service, so API, mobile and batch callers all hit it. Putting it only behind a UI button does
   not count (§4.3, §12).
7. **Bounded.** 64 KiB input, 16 KiB output, a memory ceiling (initially 32–64 MiB), a wall-time
   deadline enforced by both the host SDK and the runtime, a cap on guards per hook, and no
   mutable guest state reused across calls or tenants (§5.3).

User-triggered **actions** stay host-implemented, and the host authorizes them. The feature UI can
trigger them, but guard code cannot call them.

## Alternatives considered

- **Arbitrary workflow or mutation hooks** (guest code calls actions and writes records). Needs
  side-effect semantics, retries, compensation and composition rules that we cannot verify yet.
  This is the "general workflow engine" the MVP excludes (§14).
- **Pure transformation hooks** (a guest changes a value the host uses). Deferred. Two features
  changing the same value need explicit conflict rules (§5.2).
- **Async event handlers.** Deferred until after the guard demo. They need an outbox,
  idempotency and dead-letter handling (§5.2).
- **Declarative rule DSL only, with no guest code.** Safer and easier to analyze, but less
  expressive. It is the **documented fallback** if WP-B cannot enforce limits on TS→WASM guests
  (§5.3). It is not chosen up front, because we want to keep TS authoring if it can be done safely.
- **Guards with read access to resources during evaluation.** Rejected. It would make guards
  impure, add latency and failure modes, and open a time-of-check/time-of-use gap with the host
  transaction.

## Consequences

- Guards are easy to test with fixtures, deterministic, and composable by AND. Compatibility
  checks only have to reason about input schema and denial behavior.
- The host does more work: it builds the evidence snapshot and owns race handling, locking and
  revalidation. Evidence held outside the host transaction (for example feature storage) can
  race. The host must use host-verified immutable evidence or approval records, and any remaining
  cross-store race must be documented (§4.3, §18). The threat model lists it as an accepted
  residual risk.
- Many requested behaviors, such as "notify supervisor" or "auto-create a task", are out of scope
  for v0 and must be reported as unsupported.
- Each guarded operation gains the latency of an IPC hop plus a sandbox call.

## Verification

| Claim                                                                                     | Confirmed or refuted by                           | Status        |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------- | ------------- |
| Guest cannot reach fs/net/clock/random; trap/timeout/memory/oversize fail closed          | WP-B test matrix (`crates/runtime` sandbox tests) | Phase 0, WP-B |
| Deterministic output over 1k repeated calls; no state leaks across instances/tenants      | WP-B test matrix                                  | Phase 0, WP-B |
| p95 < 25 ms, p99 < 75 ms at 50 rps with 1 and 3 guards                                    | WP-B benchmark (`docs/phase0/sandbox.md`)         | Phase 0, WP-B |
| Guard input/result schema and `job.beforeComplete` boundary fixtures agree in Rust and TS | WP-C cross-language fixtures                      | Phase 0, WP-C |
| Direct API call is blocked by the guard; tenant B unaffected                              | Phase 1 integration e2e tests                     | planned       |
| Two guards on one hook: deny wins, stable order, bounded reasons                          | Phase 2/3 runtime composition tests               | planned       |

If WP-B cannot meet the matrix with Extism or direct Wasmtime, this ADR is superseded by one that
adopts the constrained declarative-guard fallback.
