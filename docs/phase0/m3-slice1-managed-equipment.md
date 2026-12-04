# M3 slice 1: Equipment Management through the managed path

Branch `wp/m3-managed-actions`, on `59ac599`. Not committed by the implementing agent (the lead
commits). Decision record: [ADR-0017](../adr/0017-declarative-bundles-and-snapshot-operation-grants.md).
Date: 2026-12-04. Toolchain: Node v26.14.0, rustc 1.100.1, laravel-rust 0.1.4 (all pinned in
`mise.toml`, `rust-toolchain.toml` and `Cargo.toml`).

## What was built

- **Declarative source bundles.** `eachform plan build` output (`manifest.json`, `storage.json`,
  `pages/*.json`) is pushed as is with `eachform feature push`. The protocol allows exactly one
  of `feature.json` and `manifest.json`. The build worker validates the bundle, runs the runtime's
  verification and passes the manifest through: no compile and no container. The control plane
  compiles nothing.
- **Record-operation grants in the signed snapshot.** `collectionOperations` per installation:
  stored by management (migration `2026_12_04_000000_add_installation_collection_operations`),
  set with `eachform install --operations <collection>=<op>[,<op>]`, signed into the snapshot
  and enforced by the managed runtime as in local mode. Absent grants none.
- **Managed e2e** `tests/e2e/src/equipment-managed.e2e.ts`, part of `mise run e2e:managed`.

## Bundle and digest chain

`eachform plan build apps/reference-field-service/eachform/plans/equipment-management.plan.json
--catalog …/contracts/fieldservice.catalog.json --contract …/contracts/fieldservice.contract.json
--out <dir>` wrote 6 files (`manifest.json`, `storage.json`, `pages/equipment.json`,
`pages/job-equipment.json`, `pages/equipment-edit.json`, `pages/equipment-attention.json`):

```text
manifest sha256:8dd766649bf079cc761960dfad8a7b0789974230b87ea8e5d5e0e5c6eb7bdffe
```

E2E run (fresh control database, generation numbers are per run):

| Step                       | Where the digest was read                                                                                                            | Value                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| Built locally              | `plan build` stdout                                                                                                                  | manifest `sha256:8dd76664…bdffe`                                                   |
| Reviewed                   | build report diagnostic `manifest.declarative` (`eachform build status`)                                                             | manifest `sha256:8dd76664…bdffe`                                                   |
| Built artifact             | `eachform build start --wait` → `artifactDigest`                                                                                     | artifact `sha256:7332bd49cf338c9622b53992fd5596cc63fec0221b3fbfc997a81651d404cbe0` |
| Approved                   | `eachform release approve` → `artifactDigest`, `manifestDigest` (signed descriptor)                                                  | artifact `sha256:7332bd49…4cbe0`, manifest `sha256:8dd76664…bdffe`                 |
| Installed (snapshot)       | runtime cache `generations/2/sync.json`, signed snapshot installation                                                                | artifact `sha256:7332bd49…4cbe0`                                                   |
| Activated by the runtime   | runtime cache `state.json` (`active: 2`), `artifacts/<hex>.json` manifest ref, `blobs/<manifest hex>` bytes equal to the plan output | manifest `sha256:8dd76664…bdffe`                                                   |
| Acknowledged to management | `eachform installations list` → `observed.generation`, `observed.artifact`                                                           | generation 2, artifact `sha256:7332bd49…4cbe0`                                     |

The e2e test asserts every row. The artifact digest changes with every build (the descriptor
names the build run); the manifest digest does not.

## Publish and activation steps

Roles: the stack seeds the management users `engineer@acme.test` (role engineer) and
`publisher@acme.test` (role publisher) with API tokens, passed to the CLI in `EACHFORM_TOKEN`
(never on the command line), `EACHFORM_API_URL` pointing at management. App `fieldservice`,
environment `development`.

```sh
# 0. Locally, no API: build the plan into a bundle and note the manifest digest.
eachform plan build apps/reference-field-service/eachform/plans/equipment-management.plan.json \
  --catalog apps/reference-field-service/eachform/contracts/fieldservice.catalog.json \
  --contract apps/reference-field-service/eachform/contracts/fieldservice.contract.json \
  --out target/equipment-bundle
# 1. Contract (engineer pushes, publisher activates; once per environment).
eachform contracts push apps/reference-field-service/eachform/contracts/fieldservice.contract.json --app fieldservice --env development
eachform contracts activate <contract digest> --app fieldservice --env development        # publisher
# 2. Push the bundle as built and build it (engineer).
eachform feature push target/equipment-bundle --app fieldservice
eachform build start --app fieldservice --env development --feature equipment-management --revision <n> --wait
eachform build status <build id>      # report: manifest.declarative names the plan's manifest digest
# 3. Approve exactly that artifact (publisher); prints the descriptor's manifest digest.
eachform release approve <build id> --digest <artifact digest> --trust-root target/dev-keys/trust-root.json
# 4. Install per tenant with explicit grants (publisher).
eachform install tenant-a equipment-management --app fieldservice --env development \
  --artifact <artifact digest> --grant jobs.read --collection equipment \
  --operations equipment=create,list,read,update
# Withdraw / restore.
eachform disable tenant-a equipment-management --app fieldservice --env development --reason "…"
eachform install tenant-a equipment-management … (same artifact and grants)
```

Management signs the new generation (outbox, queue worker, SLH-DSA dev keys from `mise run
keys:dev`); the runtime pulls it, verifies it and activates it atomically; the app sees the pages
on the next request.

## What the e2e test covers

`mise run e2e:managed` (`tests/e2e/src/equipment-managed.e2e.ts`, own control database
`eachform_control_e2e_equipment`, state in `target/e2e-managed-equipment`):

1. The digest chain above, published only through the CLI.
2. Tenant A supervisor in Chromium: the navigation shows Equipment and Equipment needing
   attention, lists jobs, adds a piece of equipment on a job, edits it, goes back; the stored
   record is at version 2.
3. Without `read`/`list`: every page over the collection (attention list, job equipment, edit)
   is the uniform not-found, creates and updates through them answer 404, the navigation drops
   "Equipment needing attention", the jobs-only Equipment page stays.
4. Without `create`/`update`: the attention list still serves; the create and edit pages are
   withheld and both writes answer 404. Records unchanged.
5. Cross-tenant: tenant B gets the same feature with every operation; its own job page works;
   tenant A's record id and job id, read or written by tenant B, are the uniform not-found;
   tenant A cannot name tenant B's job. Only tenant A's record exists.
6. Withdrawal: after `disable` and once the runtime serves the new generation, all four pages
   are the uniform not-found, the navigation has no Equipment entry, writes answer 404; the
   record is still in `eachform.feature_storage` at version 2; re-installing reads it back.
7. Every browser request in each flow went to the app's origin; none to the runtime.

**No mandatory guard infrastructure.** The test's stack starts the runtime without
`--policy-file` (no kill switch) and the app without `EACHFORM_TRUST_ROOT` and
`EACHFORM_ENVIRONMENT_ID` (no installation index, the guard outage bypass), and no guard policy
exists anywhere. The test asserts the signed installation index has no tenants (no hooks) and
the build report's `reproducible` is `null` (no compile ran). Everything above passed on that
stack.

## Test results

Run one at a time on 2026-12-04, infra up (`mise run infra:up`):

| Command                                                                      | Exit | Result                                                                                                                                                      |
| ---------------------------------------------------------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise x -- pnpm exec tsc -b`                                                 | 0    |                                                                                                                                                             |
| `mise run ts:lint`                                                           | 0    | after fixing 3 `vitest(valid-expect)` errors (expect with a message) in my tests                                                                            |
| `oxfmt --check` (every changed or new file, not the two untracked plan docs) | 0    | 33 files                                                                                                                                                    |
| `mise run repo:lint`                                                         | 0    |                                                                                                                                                             |
| `cargo fmt --all --check`                                                    | 0    | after `cargo fmt --all` (4 of my files)                                                                                                                     |
| `mise run rust:lint`                                                         | 0    | after factoring one `type_complexity` in a `declared.rs` test                                                                                               |
| `cargo nextest run -p eachform-protocol -p eachform-runtime --locked`        | 0    | 318 passed, 12 skipped                                                                                                                                      |
| `mise run build-worker:test` (Docker)                                        | 0    | 51 passed                                                                                                                                                   |
| `mise run ts:test` (root vitest)                                             | 0    | 3161 passed, 109 skipped (plain `pnpm exec vitest run` without mise fails 2 guest-sdk toolchain tests: `EACHFORM_GUEST_EXTISM_JS_DIR is not set`, expected) |
| `mise run management:test`                                                   | 0    | 148 passed                                                                                                                                                  |
| `mise run refapp:test`                                                       | 0    | 117 passed                                                                                                                                                  |
| `mise run e2e`                                                               | 0    | 9 files, 76 passed                                                                                                                                          |
| `mise run e2e:managed` (first attempt; no retry needed)                      | 0    | 3 files, 21 passed, 294.9 s; the equipment suite alone: 6 passed, 36 s                                                                                      |
| `mise run onboarding:smoke`                                                  | 0    | time to first panel 6670 ms                                                                                                                                 |

The full run's digest chain: plan manifest `sha256:8dd766649bf079cc761960dfad8a7b0789974230b87ea8e5d5e0e5c6eb7bdffe`,
artifact `sha256:ec4c94c1e722ae39939cc8b1852dd5a30532af548981c39e57f899c3ee2a9adf`, generation 2
(the table above is from the first, single-file run).

## One-time changes

- Management: forward-only migration adding `installations.collection_operations` (jsonb,
  default `{}`); existing rows grant no operations, as their snapshots never did.
- Protocol: additive optional members (`collectionOperations` in `installation-snapshot`,
  `installation-request`, `installation-state`); `source-bundle` accepts `manifest.json`.
  Snapshots without operations keep their exact bytes.
- E2E: `ManagedStack.startRuntime({ killSwitch: false })` and
  `startApp(env, { installationIndex: false })`; the default stays as before for the Phase 3
  suite. `vitest.managed.config.ts` includes the new suite, `vitest.config.ts` excludes it.
- Root config (not changed, requested): the `e2e:managed` task description in `mise.toml` could
  mention M3 slice 1 and the control database `eachform_control_e2e_equipment`.

## Open questions

- The management web UI neither shows nor sets record operations; its install form keeps the
  current ones within the collections it grants.
- The draft page shows a declarative bundle's `manifest.json`, but the draft preview reads only
  `feature.json`, so a declarative draft has no preview yet.
- Management does not check that operations are only given for collections with an access class
  (the runtime ignores the others, ADR-0016).
- There is no uninstall: withdrawal is `disable`, and the records remain the host's data.
- A feature that needs both a plan and guards cannot be one declarative bundle (logic is
  refused); slice 2 must pick a route.

## What slice 2 needs (typed action sequence in Customer Issue Tracking via managed FieldOps)

- The plan format and `plan build` must lower actions (host actions in the catalog) into the
  manifest; the declarative path then carries them unchanged, provided they are data, not logic.
- Grants for host actions per installation (today: permissions in `grants`), possibly an
  `actions` grant in the snapshot alongside `collectionOperations`, with the same "absent = none"
  rule and a runtime check like `operation_granted`.
- If the sequence needs a guard, either allow `logic` in declarative bundles with prebuilt WASM
  (the worker would then have to compile or verify modules) or keep guards on the template path.
- An e2e on the managed stack like this one, plus host-side idempotency and audit of the action
  sequence.
