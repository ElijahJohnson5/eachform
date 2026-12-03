# ADR-0012: Record authorization and collection grants

- **Status:** accepted (2026-12-03)
- **Date:** 2026-12-03
- **Spec refs:** §4.5 (grants intersected with actor privileges, "a feature cannot authorize
  itself"), §5.4 (feature data, actor context), §11 (threat model, audit), §12
- **Amends:** ADR-0011 (who authorizes record access; the schema registry's scope; no regular
  expressions in record schemas)
- **Review:** `docs/phase2/security-review.md` (WP-P2R), findings 1, 2, 6 and 8

## Context

Phase 2 lets feature panels read and write tenant-scoped records (ADR-0011). The WP-P2R review
found that nothing asked whether **this actor** may read or write **this record**:

- A panel was gated only if its author happened to add a resource whose host `authorize` covered
  the record id. A record-only panel was valid, loaded and served, so every user of an installing
  tenant could read and overwrite the record for any slot value they named (finding 2).
- A feature's own storage declaration was its grant: `collection_granted` returned true for every
  declared collection. Spec §4.5 requires explicit grants, intersected with actor privileges.
- The SDK trusted the feature id and collection declarations of the runtime's answer, and
  persisted declarations environment wide, so one forged answer could read another feature's
  records or lock every tenant out of a feature's later schema versions (finding 6).
- Feature-supplied `pattern`s ran on V8's backtracking engine on the host's event loop
  (finding 1), and record writes were not audited (finding 8).

The runtime cannot fix the per-actor part: it is stateless, never sees the host's users, and only
knows the tenant and the installation. The host owns identity and authorization (CLAUDE.md rules).

## Decision

1. **Collections are granted explicitly per installation.** `local-installation-config`
   installations carry an optional `collections` list; absent means none. The runtime refuses a
   grant of an undeclared collection, withholds every panel that reads or saves an ungranted one,
   and so only ever sends granted collections. Phase 3 snapshots carry the same field.
2. **Every record access is host-authorized, per slot, deny by default.**
   `slot(name, { records: { authorize, collections? } })`. `authorize({ context, host, feature,
   collection, id, access })` runs before every record read (every render, also the submit's render
   gate) and every write, with the resources' deadline; only exactly `true` allows. A panel with
   record sources or a saving form in a slot without `records` is dropped, and the submit route
   refuses it. The SDK re-checks that a panel only uses collections its resolution carries.
3. **The host may allowlist (feature, collection) pairs per slot** (`records.collections`), as it
   allowlists resources and actions, so a forged runtime answer cannot point a slot at another
   feature's records. Optional: without it, `authorize` sees `feature` and decides.
4. **The schema registry is per tenant and records a version only on a write.** Reads check
   against it. A runtime-sent declaration cannot be verified by the SDK (it never sees the
   bundle), so a version cap was rejected: a forged version within any cap poisons the same way,
   and legitimate deployments may skip versions. Records are per tenant, and so is the
   compatibility that protects them: one forged answer can at most bind the tenant whose user
   wrote under it. Signed snapshots (Phase 3) may let the SDK verify declarations outright.
5. **Record schemas have no regular-expression keyword** (`pattern`, `patternProperties`,
   `propertyNames`, `format`) in protocol v1. A later version may re-allow `pattern` additively
   once every validator compiles it with a linear-time engine (RE2-style, as Rust's `regex`
   crate) and bounds its size.
6. **Record writes and refused submits are audited** through a parallel host sink,
   `onSubmitAudit`, as protocol `submit-audit-event`s. `onAudit` keeps receiving only
   `action-audit-event`s, so hosts that validate it as such keep working.

## Alternatives considered

- **Require an authorizing resource on the same id in every record panel** (checked at load and
  in the protocol's semantic stage). Rejected: authorization would still be a property of the
  feature's tree, not of the host, and a resource answers "may this actor read X", never "may
  this actor write X".
- **A hook per collection instead of per slot.** Collections are feature-defined; the host knows
  its slots and what their context names (a job), which is what the record id is derived from.
- **One `onAudit` with a union of event types.** Breaks hosts that validate `onAudit` input as
  `action-audit-event` (the reference app, the e2e host) and forces a union on every host.
- **Cap registry version jumps.** See decision 4.

## Consequences

- Host-facing (breaking for record panels): every slot that shows panels with records needs
  `records.authorize`, and every installation that uses records needs `collections`. Hosts
  without record panels are unaffected.
- One `authorize` call per record read and write; it shares the per-request budget and deadline
  of resource calls.
- Per-tenant registry entries replace the environment-wide one (`…/<tenant>/_sys/schema/…`);
  Phase 2 had no deployed data, so no migration is provided.
- Feature authors lose `pattern`; validate shapes with `enum`, `const`, length bounds or in a host
  action.

## Verification

| Claim                                                                               | Confirmed or refuted by                                                                                                              | Status    |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| A user the host refuses can neither read nor overwrite a record, whatever the panel | `review-phase2.test.ts` WP-P2R finding 2, `records-authorize.test.ts`                                                                | confirmed |
| Ungranted collections are never served                                              | `review_phase2_records.rs` (finding 2, runtime side), `phase2_bundles.rs`                                                            | confirmed |
| A forged answer cannot reach another feature's records or lock out later versions   | `review-phase2.test.ts` WP-P2R finding 6 (both), `feature-store.test.ts`                                                             | confirmed |
| No feature-supplied regular expression reaches a validator                          | `fixtures/invalid/feature-storage/*pattern*`, `phase2_bundles.rs`, `feature-store.test.ts`, `review-phase2.test.ts` WP-P2R finding 1 | confirmed |
| Record writes and refusals are audited without values                               | `submit-audit.test.ts`                                                                                                               | confirmed |
