# ADR-0011: Feature storage lives in the host's server SDK, behind pluggable adapters

- **Status:** accepted (2026-12-02)
- **Date:** 2026-12-02
- **Spec refs:** §2 (integration is the product, local data plane, least privilege), §4.4 (Tier 2
  budget), §5.4 (feature data), §8, §11
- **Supersedes:** the spec's "runtime-owned" storage placement (§5.4); every other §5.4 rule stays

## Context

Phase 2 adds feature storage: tenant-scoped records such as a feature's checklist answers. The
spec places it in the runtime sidecar, on its own database with restricted credentials. Planning
showed what that costs the vendor:

- a new database or schema and role to provision, back up and monitor;
- database credentials and a network path for the sidecar;
- a stateful sidecar, which complicates replicas and restarts.

All of that lands on the Tier 2 "persisted feature form in 1–2 hours" budget.

Two facts make another placement natural:

- **Guards never read storage.** They are pure functions over a snapshot the host builds (ADR-0006).
  Only UI panels read and write feature data.
- **Every panel read and write already passes through the host's server SDK,** on the same-origin
  route.

The product owner asked for storage behind an interface that vendors provide, with defaults for
common backends.

## Decision

1. **Feature storage is implemented in the host's server SDK** (`@adaptive/server`). The runtime
   sidecar stays stateless: no database, no storage credentials, no migrations.
2. **The vendor passes a storage adapter** when creating the server, for example
   `storage: postgresStore({ pool, schema: 'adaptive' })`. The adapter contract is deliberately
   small:
   - get by key;
   - compare-and-set put against an expected version;
   - an atomic batch of compare-and-set puts, used for index maintenance;
   - a paged prefix scan.
3. **Built-in adapters:**
   - **Postgres:** the vendor's pool, a table in a schema of their choice; optional row-level
     security.
   - **Redis:** compare-and-set via a Lua script. Durable only when the vendor enables persistence
     (AOF), and the docs say so.
   - **SQLite:** Node's built-in `node:sqlite`, no dependency.
   - **In-memory:** for tests.

   The SDK ships an adapter conformance test suite, so custom adapters can be checked.

4. **All enforcement lives in the SDK layer above the adapter, never in adapters.**
   - Keys are derived only from trusted values: app, environment, tenant (from `resolveContext`),
     feature, collection and record id. Nothing comes raw from request input.
   - Records are validated against the collection's JSON Schema from the feature manifest.
   - Sizes, page sizes and query shapes are bounded. Only declared fields are indexed, and there is
     no arbitrary query builder.
   - Versions are optimistic.
   - Grants apply: a feature touches only the collections its manifest declares and its
     installation grants.
   - Schema changes must be additive.
   - Data persists across feature revisions and rollbacks.

   An adapter is a dumb versioned key-value store and cannot widen access unless it ignores the
   keys it is given.

5. **Feature data stays non-authoritative** (spec §12). Guards decide only from host records.
   Writes that matter to the host go through host-authorized actions.
6. **Data location is the vendor's choice.** The docs recommend a separate schema or key prefix and,
   where the backend supports it, a role restricted to that schema.

**Amended by ADR-0012 (H6, after the WP-P2R review):** grants are explicit per installation
(`collections`), every record read and write is authorized by the host per slot
(`records.authorize`), the schema registry is per tenant and records versions only on writes, and
record schemas have no regular-expression keyword.

## Alternatives considered

- **Runtime-owned Postgres (the spec's placement):** strongest separation by default, but the
  highest integration and operations cost, and it makes the sidecar stateful.
- **Runtime-owned SQLite:** no setup, but one file per replica means no shared data and harder
  backups.
- **Storage hosted by us:** customer data would leave the vendor's infrastructure, breaking the
  local data plane.

## Consequences

- Tier 2 drops to about one line of configuration plus one table, reusing the vendor's existing
  database client and backups.
- The runtime stays stateless, which simplifies every deployment pattern (same pod or task, private
  service, replicas).
- Separation between business data and feature data is weaker by default unless the vendor uses a
  separate schema or role. Tenant scoping, schemas and grants are still enforced by our layer.
- Each future host-language SDK needs its own adapters and must pass the same conformance suite.
- Phase 2's runtime storage work package is replaced by an SDK storage work package.
  `read-records`/`write-record` are not runtime endpoints.

## Verification

| Claim                                                                                       | Confirmed or refuted by                           | Status  |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------- |
| Every built-in adapter passes the same conformance suite (CAS, batches, scans, concurrency) | Phase 2 SDK storage tests                         | planned |
| Tenant A can never read or write tenant B's records through any adapter                     | Phase 2 cross-tenant suite and independent review | planned |
| A feature cannot touch undeclared or ungranted collections                                  | Phase 2 tests and review                          | planned |
| Tier 2 integration needs no new infrastructure with the Postgres adapter                    | Phase 2 reference-app integration measurement     | planned |
