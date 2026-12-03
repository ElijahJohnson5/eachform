# installation-compliance

Reference feature for the breakthrough demo (spec §1, §12): a read-only inspection panel in the
job sidebar and the `job.beforeComplete` guard. Rule (ADR-0006 gate decision 5): a `commercial`
job worth strictly more than $5,000.00 (`valueCents > 500000`) can be completed only with at
least 3 verified photos, a complete checklist and an approving supervisor.

| Path                       | What                                                                                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `feature.json`             | Authoring manifest: id, version, `requires` ranges, permissions, and the **source** files for `ui` and `logic`                |
| `ui/inspection-panel.json` | `ui-tree` for `job.details.sidebar`: reads `jobs.get` with `{ jobId: { bind: "slot.jobId" } }`; the panel id is the file name |
| `hooks/before-complete.ts` | The guard (TypeScript, compiled to WASM); `before-complete.test.ts` runs it against the shared protocol fixtures              |
| `hooks/test-guests/`       | Hostile and trivial guests for the sandbox tests (not part of the bundle)                                                     |
| `scripts/bundle.ts`        | Builds the bundle                                                                                                             |

## Bundle

```sh
mise run feature:bundle   # -> target/features/installation-compliance/
```

The output is what the runtime loads (`local-installation-config` → `features.<id>.bundle`):
`manifest.json` (a canonical `feature-manifest`), `ui/inspection-panel.json` and
`hooks/before-complete.wasm`. The script validates each UI tree as a protocol `ui-tree`, compiles
each guard with the pinned guest toolchain (`@adaptive/guest/build`) and validates the manifest.

**Digests.** As the protocol's `digest` definition says: over the RFC 8785 canonical JSON for JSON
files (reformatting the UI tree doesn't change its digest), over the raw bytes for the WASM. The
runtime accepts either form for JSON files and recomputes both at load time.

**Why the manifest isn't committed.** extism-js output is not bit-for-bit reproducible
(`docs/phase0/sandbox.md`, finding 5): every build produces a module with a different digest, so
a committed `manifest.json` would be stale after the next build. The bundle is a build output
under `target/`, like the guest modules of `guests:build`.
