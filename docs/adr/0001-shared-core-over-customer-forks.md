# ADR-0001: Shared core with per-tenant feature installations, not customer forks

- **Status:** tentative
- **Date:** 2026-12-02
- **Spec refs:** §1, §2, §4.2, §5.1, §6, §7, §10, §12

## Context

The vendors we target get recurring requests for customer-specific behavior. Today they answer
with a fork, a long-lived branch, a per-customer `if (tenant === ...)` in core code, or a refusal.
Forks and branches multiply the cost of every core upgrade. Tenant conditionals put
customer-specific logic into the shared codebase and its release cycle.

The spec (§1, §2) makes "no customer-specific forks or permanent one-off branches" the product's
reason to exist. One shared product must support many independently versioned feature
installations, and the host keeps control of identity, authorization, business invariants and
commits.

## Decision

1. There is **one core codebase per host application**. Customer-specific behavior lives in
   **features**: immutable, digest-addressed bundles of UI tree, storage schema, guard logic,
   declared contract requirements, permissions, tests and source (§5.1).
2. A feature attaches to the core only through **named, versioned contract points** that the host
   chooses to expose: slots, resources, actions and hooks (§4.2). Nothing else in the host is
   reachable.
3. Per-tenant behavior comes from **installations**: an `(environment, tenant, feature)` row that
   selects one exact artifact digest plus a grant set (§7). Tenant B runs the same core binary as
   tenant A; it just has no installation.
4. Features never patch, monkey-patch or override host code, and they cannot widen host
   permissions. Host checks run first, and a feature can only add restrictions (see ADR-0006).
5. Contract changes in the core are checked against every affected installation before release
   (§10). A failing or unknown result blocks the release unless the vendor records an audited
   exception. Repairs ship as new feature revisions, never as edits to published artifacts.

## Alternatives considered

- **Per-customer forks or branches.** Full flexibility, but every core change must be merged N
  times. This is the cost the product exists to remove.
- **Tenant conditionals and feature flags in core code.** Cheap at first. Customer logic then
  ships in the core's release train, is reviewed by core engineers, and builds up as dead
  branches. Flags work well for rollout, but they are not a way to package customer-specific
  data and UI.
- **Generic rules/workflow engine or custom fields.** Covers simple validation and extra fields.
  It does not cover native UI with its own tenant-scoped data plus a server-side guard, which is
  the combination we are betting on (§1). These tools remain the baseline we must beat (§16).
- **Arbitrary plugin code with full host access** (classic plugin systems). Breaks host
  sovereignty and isolation (§2). Rejected for v0.

## Consequences

- The host has to do integration work up front: it must expose contract points and put guards on
  its authoritative mutation paths. That makes integration cost the main product risk (§4.4).
- Feature reach is limited to what the host exposes. Requests that need unexposed core changes
  are reported as unsupported (§9) and are not worked around.
- We commit to lifecycle tooling: contract snapshots, compatibility runs, per-installation
  desired/actual state, rollback and audit. Without it, installations turn into forks again.
- Feature data has to outlive feature code revisions (§5.4), so storage schemas are additive-only.
- Combinations of features on one tenant can interact. v0 keeps composition to deny-wins guards
  only (ADR-0006) so the combinations stay tractable.

## Verification

Not verified. The decision is a product hypothesis (§1). Evidence will come from:

| Evidence                                                                                                    | Where         |
| ----------------------------------------------------------------------------------------------------------- | ------------- |
| Handwritten feature changes tenant A's behavior only; tenant B unaffected; same host build                  | Phase 1 gate  |
| Direct API call cannot bypass the guard (`tests/e2e`, direct-API bypass test)                               | Phase 1 gate  |
| A host contract change in a branch is detected by CI, blocks the release, and a repaired revision passes    | Phase 4 gate  |
| Second, independently structured app integrates without rewriting its architecture, within one engineer-day | Phase 6 gate  |
| Share of real vendor requests that fit the primitives without core changes (30 requests, 10 vendors)        | §16 (founder) |

If most real requests need core changes the host has not exposed, this ADR's premise fails and
the product scope must be reconsidered (§16).
