# E2E tests

Cross-plane, host, security and outage tests (spec §15): the exit gates of
`docs/plans/phase1-plan.md` and `docs/plans/phase2-plan.md`, against the real pieces:

- Postgres from `mise run infra:up` (the reference app's `fieldservice_test` database, reset per
  run and reseeded per test; don't run `refapp:test` at the same time),
- the reference app's feature storage in the same database (`adaptive.feature_storage`, the SDK's
  Postgres adapter), cleared with the rest of the data by every reseed,
- the real runtime sidecar with the app's local installation config (`target/refapp-runtime`,
  pinned to the contract and the freshly built bundle: tenant-a has installation-compliance
  with the inspection checklist form, tenant-b nothing), as a process
  (`target/debug/eachform-runtime`, default) or as the compose service (`E2E_RUNTIME=compose`,
  image `eachform-runtime:dev`, as in CI),
- the built reference app under `next start`, three times: with the runtime's key, with a wrong
  key, and pointed at a port nobody listens on,
- Chromium through Playwright for the job page.

```sh
mise run infra:up
mise run e2e:browsers   # once: downloads the Chromium build Playwright pins
mise run e2e            # builds the app, bundle and runtime, then runs src/*.e2e.ts
E2E_RUNTIME=compose mise run e2e   # same against the container (mise run runtime:image first)
E2E_VERBOSE=1 mise run e2e         # also print runtime and app logs
```

| File                | Exit-gate tests                                                                         |
| ------------------- | --------------------------------------------------------------------------------------- |
| `completion.e2e.ts` | 1 (REST, batch), 2 (full evidence, 500000 vs 500001), 3 (tenant B completes), 7         |
| `slots.e2e.ts`      | 3 (no panel for tenant B), 4 (panel with `jobs.get` data, no leaks), 6 (route security) |
| `outage.e2e.ts`     | 5 (runtime down, wrong key, hung; tenant B too), batch included                         |
| `browser.e2e.ts`    | 1 (server action), 3 and 4 (rendered page), 6 (the browser only talks to the app)       |
| `checklist.e2e.ts`  | Phase 2 exit gate in the reference app (below)                                          |
| `phase2.e2e.ts`     | Phase 2 canonical flow (below)                                                          |

`checklist.e2e.ts` is the Phase 2 exit gate (`docs/phase2/integration-report.md`): in Chromium,
a technician fills the inspection checklist by keyboard and submits it (answers stored, reload
shows them, the host's checklist record written by `jobs.recordInspection`, the guard then only
waits on the remaining evidence); partial answers stay a draft; a concurrent edit gets the 409
"changed elsewhere" alert; an over-long note (sent by a modified client) gets the 422 field
error; a double click sends one submit and a retried attempt replays (audit `replayed`); with
photos verified and approval given, the job completes. Authority stays with the host: a stored
record with every answer `true` but no action does not let the guard allow; another technician
and tenant B get no panel and cannot write; tenant B still completes; with the runtime down the
panel is absent, a submit is refused and completion fails closed.

`phase2.e2e.ts` covers the canonical Phase 2 flow without the reference app:
`@eachform/server` with a SQLite storage adapter resolves the slot through the real runtime binary
loaded with `crates/runtime/tests/fixtures/phase2-local` (its own process, its own key), and the
`@eachform/react` browser client sends every request and parses every answer. It checks a record
source binding `null` and then the whole record, a form submit (create from `null`, update by
version), a stale version (409 with the current record), invalid values (422 field errors), a
button whose action input comes from SDK-resolved data, an idempotent replay of one attempt, and
tenant isolation (no panel, no submit and no stored key for another tenant). It needs
`target/debug/eachform-runtime` and is skipped, with a warning, when it is missing
(`E2E_RUNTIME=compose` does not build it).

Files are `*.e2e.ts` so the root Vitest config (`mise run check`) doesn't pick them up.
