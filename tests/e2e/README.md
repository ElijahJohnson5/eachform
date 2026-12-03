# E2E tests

Cross-plane, host, security and outage tests (spec §15). Phase 1: the exit gate of
`docs/plans/phase1-plan.md`, against the real pieces:

- Postgres from `mise run infra:up` (the reference app's `fieldservice_test` database, reset per
  run and reseeded per test; don't run `refapp:test` at the same time),
- the real runtime sidecar with the app's local installation config (`target/refapp-runtime`:
  tenant-a has installation-compliance, tenant-b nothing), as a process
  (`target/debug/adaptive-runtime`, default) or as the compose service (`E2E_RUNTIME=compose`,
  image `adaptive-runtime:dev`, as in CI),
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

Files are `*.e2e.ts` so the root Vitest config (`mise run check`) doesn't pick them up.
