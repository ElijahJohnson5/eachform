# installation-compliance

Reference feature for the breakthrough demo (spec §1, §12): a read-only inspection panel in the
job sidebar and the `job.beforeComplete` guard. Rule (approved, ADR-0021; it replaces ADR-0006
gate decision 5): a `commercial` job of any value can be completed only with at least 3 verified
photos and a complete checklist, and one worth strictly more than $5,000.00
(`valueCents > 500000`) also needs an approving supervisor. Standard jobs are not checked. The
guard only denies: who may complete a job at all is the host's own rule.

Phase 2 adds an **inspection checklist form** to the panel (feature version 1.1.0). The feature
stores the technician's answers in its own `inspections` collection (feature storage, kept by
the host's server SDK in the host's database, ADR-0011), one record per job. Submitting the form
saves the record and then calls the host action `jobs.recordInspection` with the three answers;
the host decides whether the inspection is complete and, if so, writes its own checklist record.
The guard is unchanged: it still decides only from the host's records, so stored answers alone
can never let a job complete (spec §12: extension-owned drafts cannot decide authority).

| Path                       | What                                                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `feature.json`             | Authoring manifest: id, version, `requires` ranges, permissions, and the **source** files for `ui` and `logic`                                                                                                                                         |
| `ui/inspection-panel.json` | `ui-tree` for `job.details.sidebar`: the evidence status from `jobs.get` (`{ jobId: { bind: "slot.jobId" } }`), and the checklist form over the `inspections` record of the job (`record` source keyed by `slot.jobId`); the panel id is the file name |
| `storage.json`             | `feature-storage`: the `inspections` collection (three required booleans, `notes` up to 300 characters)                                                                                                                                                |
| `hooks/before-complete.ts` | The guard (TypeScript, compiled to WASM); `before-complete.test.ts` runs it against the shared protocol fixtures                                                                                                                                       |
| `hooks/test-guests/`       | Hostile and trivial guests for the sandbox tests (not part of the bundle)                                                                                                                                                                              |
| `scripts/bundle.ts`        | Builds the bundle                                                                                                                                                                                                                                      |

## Bundle

```sh
mise run feature:bundle   # -> target/features/installation-compliance/
```

The output is what the runtime loads (`local-installation-config` → `features.<id>.bundle`):
`manifest.json` (a canonical `feature-manifest`), `storage.json`, `ui/inspection-panel.json` and
`hooks/before-complete.wasm`. The script validates the storage as a protocol `feature-storage`
and each UI tree as a protocol `ui-tree` that fits that storage (`checkTreeStorage`, the check the
runtime runs at load), compiles each guard with the pinned guest toolchain
(`@eachform/guest/build`) and validates the manifest. The reference app's
`mise run refapp:runtime-config` copies the bundle next to the app's contract and pins both in
the runtime config (`contractDigest`, `manifestDigest`).

## The checklist form

| Piece            | What                                                                                                                                                                                                                                                                                                                                                                     |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Record           | `inspections/<jobId>`: `panelsSecured`, `wiringChecked`, `labelsApplied` (required booleans; checkboxes always submit), `notes` (optional, at most 300 characters, under the protocol's 500-character cap on any submitted string so an over-long note meets the per-field check (422, shown on the field) rather than a 400; `maxRecordBytes` 4096 covers any escaping) |
| Indexes          | None. The panel reads one record by id (the job id) and nothing lists or filters inspections; an index could never be removed again (additive changes only), so none is declared until a query needs it                                                                                                                                                                  |
| Form             | Three checkboxes and a notes input, each starting from the stored answer; `saveRecord` writes the record with the shown version (a stale version is a 409, "changed elsewhere")                                                                                                                                                                                          |
| `thenAction`     | `jobs.recordInspection` with `jobId` from `slot.jobId` and the three answers from `form.*`. The notes stay in feature storage                                                                                                                                                                                                                                            |
| `requires`       | `actions: { "jobs.recordInspection": "^1.0.0" }`; permissions `jobs.read` and `inspections.write`, which the installation must grant                                                                                                                                                                                                                                     |
| What it can't do | Mark the checklist complete itself, or reach the guard: the guard input is built by the host from its own tables. A record with every answer `true` but no successful action changes nothing about completion                                                                                                                                                            |

**Digests.** As the protocol's `digest` definition says: over the RFC 8785 canonical JSON for JSON
files (reformatting the UI tree doesn't change its digest), over the raw bytes for the WASM. The
runtime accepts either form for JSON files and recomputes both at load time.

**Why the manifest isn't committed.** extism-js output is not bit-for-bit reproducible
(`docs/phase0/sandbox.md`, finding 5): every build produces a module with a different digest, so
a committed `manifest.json` would be stale after the next build. The bundle is a build output
under `target/`, like the guest modules of `guests:build`.
