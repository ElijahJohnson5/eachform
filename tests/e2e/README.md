# E2E tests

Cross-plane, host, security and outage tests (spec §15): the exit gates of
`docs/plans/phase1-plan.md` and `docs/plans/phase2-plan.md`, against the real pieces:

- Postgres from `mise run infra:up` (the reference app's `fieldservice_test` database, reset per
  run and reseeded per test; don't run `refapp:test` at the same time),
- the reference app's feature storage in the same database (`eachform.feature_storage`, the SDK's
  Postgres adapter), cleared with the rest of the data by every reseed,
- the real runtime sidecar with the app's local installation config (`target/refapp-runtime`,
  pinned to the contract and the freshly built bundles: tenant-a has installation-compliance
  with the inspection checklist form, scheduled-jobs, equipment-management and customer-issue-tracking, built from
  `eachform/plans/*.plan.json`; tenant-b nothing), as a process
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

| File                    | Exit-gate tests                                                                                     |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `completion.e2e.ts`     | 1 (REST, batch), 2 (full evidence; approval at 499999, 500000 vs 500001), 3 (tenant B completes), 7 |
| `slots.e2e.ts`          | 3 (no panel for tenant B), 4 (panel with `jobs.get` data, no leaks), 6 (route security)             |
| `outage.e2e.ts`         | 5 (runtime down, wrong key, hung; tenant B too), batch included                                     |
| `browser.e2e.ts`        | 1 (server action), 3 and 4 (rendered page), 6 (the browser only talks to the app)                   |
| `checklist.e2e.ts`      | Phase 2 exit gate in the reference app (below)                                                      |
| `phase2.e2e.ts`         | Phase 2 canonical flow (below)                                                                      |
| `custom-pages.e2e.ts`   | M2 slice 3: a plan-built feature's navigation entry and pages; uniform 404 otherwise                |
| `equipment.e2e.ts`      | M2 slice 4: a plan-built feature's own records on pages (access class, restart, 404s)               |
| `issues.e2e.ts`         | M2 slice 4: a second record feature on the frozen integration (coexistence, cross-feature)          |
| `issues-resolve.e2e.ts` | M3 slice 2: resolve an issue on a completed job with an internal note, in the browser               |
| `regions.e2e.ts`        | E6-x experiment: a tenant's replacement of the job page's main column (own runtime and app server)  |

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

## Managed stack: Phase 3 and M1 Studio (`mise run e2e:managed`)

`vitest.managed.config.ts` runs these files, one after the other, each starting its own stack
(`src/managed/stack.ts`) against the reference app's `fieldservice_test` database and its own,
recreated control database:

| File                                                         | Control database                      | What it proves                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------------------ | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `phase3.e2e.ts`                                              | `eachform_control_e2e`                | Phase 3 exit gate: build, approve, install, ack, atomic activation, rollback, outage, tamper, expiry                                                                                                                                                                                                                                                                                                                                                                      |
| `studio.e2e.ts`                                              | `eachform_control_e2e_studio`         | M1 Studio gate with two mapped tenants (below)                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `equipment-managed.e2e.ts`                                   | `eachform_control_e2e_equipment`      | M3 slice 1: Equipment Management published through the managed path (ADR-0017)                                                                                                                                                                                                                                                                                                                                                                                            |
| `issues-managed.e2e.ts` (scenarios in `src/issues-managed/`) | `eachform_control_e2e_issues`         | M3 slice 2: the issue plan's action sequence, managed: success, refusals, invalid transitions, partial failure and retry, unknown outcome (ADR-0018)                                                                                                                                                                                                                                                                                                                      |
| `studio-publish.e2e.ts` (stack in `src/studio-publish/`)     | `eachform_control_e2e_studio_publish` | M3 slice 3: a tenant admin previews a trusted revision in Studio, requests publication; the provider approves the exact artifact; Studio shows active after runtime ack; compatible rollback keeps records, incompatible rollback refused; cross-tenant and stale approval refused (ADR-0020)                                                                                                                                                                             |
| `guard-rollout.e2e.ts` (stack in `src/guard-rollout/`)       | `eachform_control_e2e_guard_rollout`  | M3 slice 4: two runtime instances as the guard fleet; stage, blocked activation, both attest, activate; REST, page and batch completions with receipts; a restarted instance refused until it re-attests; a held (stale) instance blocks the next rollout; expired readiness and short lease refused; offline suspension with the kill switch (tenant B and other work go on); rollback at a higher generation; stale and replayed receipts refused (ADR-0021)            |
| `plan-guards.e2e.ts` (steps in `src/plan-guards/`)           | `eachform_control_e2e_plan_guards`    | M3 slice 5: the completion guard built from a feature plan (`plan build`, reviewed container build with the acceptance cases, approval) on slice 4's two-runtime stack: the $5,000 plan rolled out (REST at 499,999 / 500,000 / 500,001 cents with evidence and approval varied, page, batch), the $2,500 refinement blocked by a held runtime then activated, offline suspension, rollback to the $5,000 plan at a higher generation, a stale receipt refused (ADR-0022) |

`studio.e2e.ts` starts only management's web server and the built reference app with the
Studio relay configured (`EACHFORM_STUDIO_URL`, `EACHFORM_STUDIO_BROKER_TOKEN`). The provider
owner issues the broker and opts tenants in through the Console in Chromium. It checks that an
Acme admin opens `/studio` without another login and saves and reads back the fixture draft
(the browser never contacts management); the save is idempotent; Birch cannot read Acme's draft
by draft or feature ID, through the relay or the control plane, and gets the same response as for
an unknown ID; provider build and runtime blob routes refuse the tenant-owned slug and source
digest; sessions are one-time, nonces cannot be replayed, provider API tokens, a Studio session,
an unmapped tenant and a non-admin role cannot open a session, and an unused session expires in
real time; the relay refuses host API tokens, a wrong or missing origin, cross-site fetch
metadata, a missing CSRF header, unlisted operations, query strings and supervisors; a host role
downgrade, tenant opt-out and host logout cut off the next request; revoking the broker in the
Console stops the relay, the exchange and sessions issued before.
