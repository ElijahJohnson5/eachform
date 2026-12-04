# FieldOps: reference field-service app

A deliberately ordinary multi-tenant field-service SaaS (spec §12): organizations, technicians,
supervisors, jobs and job photos, with a web UI, a REST API and a batch script. It was built without
extension points and tagged `ref-app-baseline`; the Phase 1 integration of Eachform (one slot,
one read resource, one guard hook) and the Phase 2 additions (feature storage, one host action,
a feature form) sit on top of that tag so their effort can be measured
(`docs/phase1/integration-report.md`, `docs/phase2/integration-report.md`).

**Stack:** Next.js 16.4 (App Router, server actions, route handlers), React 19.3, TypeScript 7,
Postgres 18 through Drizzle ORM 0.45 on node-postgres 8.23, Tailwind CSS 4.3, Vitest 5. Exact
versions are pinned in the `catalog:` in `pnpm-workspace.yaml`.

## Run it

```sh
mise run infra:up            # Postgres (creates the fieldservice and fieldservice_test DBs)
mise run refapp:seed         # apply migrations, then replace all data with the demo data below
mise run runtime:image       # once: build the runtime sidecar image (eachform-runtime:dev)
mise run refapp:runtime:up   # bundle the feature, assemble and pin the runtime config, start the sidecar
mise run refapp:dev          # next dev on http://localhost:3000
```

`.env` needs `EACHFORM_RUNTIME_KEYS` (`echo "dev-1:$(openssl rand -hex 32)"`): the runtime accepts
that key and the app signs with its first entry. Open the app at exactly **`APP_ORIGIN`**
(`http://localhost:3000` by default; not `127.0.0.1`, which is a different origin): the slot
route only accepts browser requests whose `Origin` is `APP_ORIGIN` and answers 403 otherwise, so
the feature panel doesn't render. The server log then says so
(`eachform.slot.origin_rejected` with the received and expected origin). To use another host or
port, set `APP_ORIGIN` (and `PORT`) in `.env`.

Without the runtime the app still runs, but every job completion fails closed with 503
`completion_unavailable` (see "Eachform integration").

The tasks set `DATABASE_URL` from the repo-root `.env` (`FIELDSERVICE_DB_PASSWORD`,
`POSTGRES_PORT`). To run the package scripts by hand, export
`DATABASE_URL=postgres://fieldservice:fieldservice@127.0.0.1:54320/fieldservice` first.

| Task                                                                            | What                                                                |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `mise run refapp:dev`                                                           | Development server (`PORT` to change the port)                      |
| `mise run refapp:runtime:up` / `refapp:runtime:down`                            | Start (recreate) / stop the runtime sidecar for the app             |
| `mise run refapp:contract`                                                      | Re-export `eachform/contracts/fieldservice.{contract,catalog}.json` |
| `mise run e2e`                                                                  | Exit-gate tests against the real runtime and Chromium (`tests/e2e`) |
| `mise run refapp:migrate`                                                       | Apply pending `migrations/*.sql`                                    |
| `mise run refapp:seed`                                                          | Migrate, then reset the development data to the demo data           |
| `mise run refapp:complete-jobs -- --tenant tenant-a --user <email> <job-id>...` | Batch completion                                                    |
| `mise run refapp:test`                                                          | All tests, including Postgres ones (resets `fieldservice_test`)     |
| `mise run ts:refapp`                                                            | Production build (`next build`, also type-checks); part of `check`  |

## Demo data

Every user's password is `field-service-demo`. API tokens are fixed for local development only
(real tokens come from `pnpm create-api-token --tenant <org> --user <email>`, with `DATABASE_URL`
set, and are stored as sha256 hashes).

| Organization (id, external id)                      | User                    | Role       | API token                  |
| --------------------------------------------------- | ----------------------- | ---------- | -------------------------- |
| Acme Solar Installations (`org_acme`, `tenant-a`)   | `admin@acme.test`       | admin      | `fst_dev_acme_admin`       |
|                                                     | `supervisor@acme.test`  | supervisor | `fst_dev_acme_supervisor`  |
|                                                     | `tech1@acme.test`       | technician | `fst_dev_acme_tech1`       |
|                                                     | `tech2@acme.test`       | technician | `fst_dev_acme_tech2`       |
| Birch Mechanical Services (`org_birch`, `tenant-b`) | `admin@birch.test`      | admin      | `fst_dev_birch_admin`      |
|                                                     | `supervisor@birch.test` | supervisor | `fst_dev_birch_supervisor` |
|                                                     | `tech1@birch.test`      | technician | `fst_dev_birch_tech1`      |
| Cedar Roofing Cooperative (`org_cedar`, `tenant-c`) | (consultant only)       |            |                            |

`consultant@fieldops.test` belongs to three organizations: admin at Acme (where it signs in; API
token `fst_dev_consultant`), admin at Birch and supervisor at Cedar (no jobs). Users with more
than one membership get an organization switcher in the header. It moves the current session to
another organization the user belongs to (membership checked in the same database statement), and
every later request, Eachform Studio included, resolves the actor from the session again.

`fst_dev_acme_revoked` is a revoked token. Jobs (values in integer cents):

| Job id                          | Kind       | Value  | Status      | Technician |
| ------------------------------- | ---------- | ------ | ----------- | ---------- |
| `job_acme_commercial_high`      | commercial | 750000 | in_progress | tech1      |
| `job_acme_commercial_threshold` | commercial | 500000 | scheduled   | tech1      |
| `job_acme_commercial_low`       | commercial | 320000 | scheduled   | tech2      |
| `job_acme_standard_high`        | standard   | 910000 | in_progress | tech1      |
| `job_acme_standard_unassigned`  | standard   | 18500  | scheduled   | (none)     |
| `job_acme_completed`            | commercial | 610000 | completed   | tech2      |
| `job_birch_commercial_high`     | commercial | 750000 | in_progress | tech1      |
| `job_birch_commercial_low`      | commercial | 240000 | scheduled   | tech1      |
| `job_birch_standard`            | standard   | 22000  | scheduled   | tech1      |

Photos are synthetic references (`storage_key` like `synthetic/tenant-a/<job>/<photo>.jpg`, no
image behind it). `job_acme_commercial_high` has `pho_acme_high_1` and `_2` (verified by the
supervisor) and `_3` (not verified). All ids are in `src/server/db/seed-data.ts`.

## Access rules

- Technicians see and complete only the jobs assigned to them. Supervisors and admins see and
  complete every job of their organization.
- Everything is scoped to the actor's organization. Jobs of other organizations, and jobs a
  technician isn't assigned to, are reported as not found (404).
- Completed jobs can't be completed again (409).
- Inspection evidence: whoever can work on a job (its technician, a supervisor or an admin) can
  mark its inspection checklist complete; only supervisors and admins can approve it. Both are
  insert-only records (`job_checklists`, `job_approvals`) written under the job row lock, and
  can't be added to completed jobs. The job page shows them in its "Inspection" card.
- Photo verification: only supervisors and admins can mark a job's photo verified ("Verify
  photo" on the job page, or the REST endpoint). It records who and when (`verified_by`,
  `verified_at`), is written under the same job row lock, is idempotent (the first verification
  wins), can't happen on completed jobs, and is final: the database refuses to change or
  withdraw a verification (migration `0003_photo_verification.sql`). Together with the checklist
  and approval, the whole compliance flow can be done in the browser.
- Inspection checklist form (tenant A's installation-compliance feature, in the job sidebar):
  whoever can work on an open job may save the checklist answers (panels, wiring, labels, notes).
  Saving runs the host action `jobs.recordInspection`: when all three items are confirmed, it
  writes the same insert-only checklist record as "Mark checklist complete" (same writer rule and
  job row lock); otherwise the answers stay a draft in feature storage and decide nothing.
- Every action call is appended to `action_audit_events` (who, what, trigger, outcome, input
  digest; never the input).
- The organization and user always come from the session or API token, never from the request.

## Eachform integration

Tenant `tenant-a` (Acme) has the `installation-compliance` feature installed
(`eachform/eachform.local.json`); `tenant-b` (Birch) has nothing. The feature adds an inspection
panel to the job sidebar (the evidence status, read-only, and an inspection checklist form whose
answers the feature stores) and a guard on job completion: every commercial job needs 3 verified
photos and a complete checklist, and one over $5,000.00 also a supervisor approval. The checklist counts only once
the host has recorded it (`jobs.recordInspection` or "Mark checklist complete").

| File                                                                         | What                                                                                                                                                                                                                     |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/server/eachform.ts`                                                     | `createEachformServer` (app `fieldservice`, env `development`), `resolveContext`, resource `jobs.get`, action `jobs.recordInspection`, hook `job.beforeComplete`, slot `job.details.sidebar`, feature storage, `onAudit` |
| `src/server/eachform/completion-guard.ts`                                    | Builds the snapshot from host records and calls the guard inside `completeJob`                                                                                                                                           |
| `app/api/eachform/slots/route.ts`                                            | Same-origin slot route (`eachform.handleSlotRequest`)                                                                                                                                                                    |
| `app/(app)/jobs/[id]/page.tsx`                                               | `<EachformSlot name="job.details.sidebar" …>` in the job page's sidebar (a server component; no wrapper of the app's own)                                                                                                |
| `src/ui/eachform-components.tsx`                                             | Panels and form controls render with the app's Tailwind styles, each panel in a card (`Panel`)                                                                                                                           |
| `eachform/contracts/fieldservice.contract.json`                              | The exported contract (committed; `refapp:contract-check` in `check` fails on drift)                                                                                                                                     |
| `eachform/eachform.local.json`                                               | The runtime's local installation config (tenant A: `jobs.read`, `inspections.write`); `refapp:runtime-config` pins it to the contract and bundle                                                                         |
| `app/api/eachform/submit/route.ts`                                           | Same-origin submit route for feature forms (`eachform.handleSubmitRequest`)                                                                                                                                              |
| `migrations/0005_*.sql`, `0006_*.sql`                                        | Feature storage table `eachform.feature_storage` (the SDK's Postgres adapter DDL, then the schema rename)                                                                                                                |
| `src/server/audit/action-audit.ts`                                           | The app's action audit log (`onAudit`), table `action_audit_events` (migration 0004)                                                                                                                                     |
| `eachform dev pin` (`@eachform/cli`)                                         | Sets `contractDigest`/`manifestDigest` in the assembled runtime config (`refapp:runtime-config`)                                                                                                                         |
| `custom.page` page surface, `jobs.list` resource (`src/server/eachform.ts`)  | Feature pages at `/custom/<slug>` with main navigation entries; supervisors and admins of the organization open them (`canOpenFeaturePages`) (ADR-0015)                                                                  |
| `app/(app)/custom/[slug]/page.tsx`, `app/(app)/layout.tsx`                   | Every feature page (`eachform.resolvePage`, `<EachformPage>`; anything else is the app's 404) and the navigation entries (`eachform.listNavigation`)                                                                     |
| `app/api/eachform/pages/route.ts`                                            | Same-origin page route (`eachform.handlePageRequest`; uniform `404 {"error":"not_found"}`)                                                                                                                               |
| `eachform/contracts/fieldservice.catalog.json`                               | The exported Capability Catalog: what feature plans may use (committed; drift-checked with the contract)                                                                                                                 |
| `eachform/plans/*.plan.json`                                                 | Feature plans; `refapp:runtime-config` checks each against the catalog and builds it into `features/<name>` (`eachform plan build`)                                                                                      |
| `job-anchored` access class on `custom.page` (`src/server/eachform.ts`)      | Feature records about a job on pages: read and list when the user can see the job, create and update while it is open (`canAccessJobEvidence`); one rule for every feature (ADR-0016)                                    |
| `app/api/eachform/page-submit/route.ts`, `Link` in `eachform-components.tsx` | Same-origin page submit route (`eachform.handlePageSubmitRequest`) and links between a feature's pages (`/custom/<slug>?<context>`)                                                                                      |

**Identity.** The trusted context is built from the same authentication as the REST API
(`authenticateRequest`: bearer token, or session cookie plus same-origin check): tenant = the
organization's external id, actor = `{ id: userId, roles: [role] }`. The app's own `Actor` rides
along as `host` for the `jobs.get` resolver (the SDK never sends it to the runtime). Nothing in a
request body, query or slot context is used for identity.

**Guard on the authoritative path.** `completeJob` locks the job row, runs the app's own checks,
then (still in the transaction) reads the evidence (verified photo ids, checklist record,
approval record) and calls `job.beforeComplete`. Checklist and approval writers take the same
row lock and the records are insert-only, so the snapshot is exactly what gets committed. Every
entry point goes through it:

| Outcome                                             | Server action (job page)         | REST `POST /api/jobs/{id}/complete`                                                                | Batch                                                 |
| --------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Allowed (or no guard installed, state known)        | completes                        | 200 `{ job }`                                                                                      | `<id>\tcompleted`                                     |
| Denied                                              | message plus one line per reason | **422** `{ error: "completion_blocked", message, reasons: [{ feature, code, message }], traceId }` | `<id>\tfailed\tcompletion_blocked\t<reasons>`, exit 1 |
| Unavailable (runtime down, bad key, timeout, trap…) | "could not be checked" + trace   | **503** `{ error: "completion_unavailable", message, reasons: [], traceId }`                       | `<id>\tfailed\tcompletion_unavailable\t…`, exit 1     |

422 rather than 409: 409 already means "the job's state conflicts" (already completed), and
clients should be able to tell "fix the evidence" from "reload the job". The SDK's
`GuardDeniedError`/`GuardUnavailableError` carry these codes (`errorCodes` on the hook), the
status and the reasons; each entry point maps them in a few lines.

**Fail closed for everyone (local mode).** While the runtime is unreachable the app can't know
whether a tenant has guards, so completions fail for tenant B too (Phase 1 default, open question
in `docs/plans/phase1-plan.md`).

**Managed mode (Phase 3).** With the runtime syncing signed snapshots from the control plane
(`mise run stack:managed`, [docs/phase3/managed-stack.md](../../docs/phase3/managed-stack.md)),
the app opts in to the signed installation index with two settings and no code beyond
`installationIndex: installationIndexFromEnv()`: `EACHFORM_TRUST_ROOT` (the control plane's
`trust-root.json`; `mise run keys:dev` writes `target/dev-keys/trust-root.json`) and
`EACHFORM_ENVIRONMENT_ID` (printed by `mise run management:seed`, shown in the management UI's
integration guide). Then, during a runtime outage, a tenant the newest verified index proves has
no `job.beforeComplete` guard (tenant B) can still complete jobs; tenant A still fails closed.
Neither set (local mode, `next build`, the contract export): the bypass is off. The feature
itself then comes from the control plane, not from `eachform/eachform.local.json`.

**Slots.** The browser posts `{ slot, slotContext: { jobId } }` to `/api/eachform/slots` with the
`x-eachform-request: 1` header. The SDK asks the runtime which panels apply to the session's
tenant, then resolves `jobs.get` with the app's `getJobForActor`, so a job the user can't see
yields no panel (logged with a diagnostic id). The browser never talks to the runtime.

**Feature storage.** `createEachformServer({ storage: postgresStore({ pool, schema: 'eachform' }) })`
keeps feature records (the checklist answers, one record per job, keyed by job id under the
session's tenant) and the stored results of action calls in `eachform.feature_storage`, created
by migration 0005 with exactly the SDK's DDL and renamed to the SDK's default schema by 0006. What development uses: the app's own Postgres, role
(`fieldservice`) and pool, handed over lazily (`{ query, connect }` that calls `getPool()`) because
`next build` and the contract export import `eachform.ts` without a database. The schema keeps
feature data apart from the app's tables, and `PUBLIC` has no rights on it. In production, follow
the SDK's isolation advice instead: a login role that may only use the `eachform` schema
(`USAGE` on it, `SELECT, INSERT, UPDATE, DELETE` on the table; see the migration) and a second
pool for that role; create the table with the migration role. The seed and the test reset clear
the table with the rest of the data. Feature records are never authoritative: completion reads
only the app's evidence tables.

**Action.** `jobs.recordInspection` 1.0.0 (`{ jobId, panelsSecured, wiringChecked,
labelsApplied }` → `{ checklistComplete }`, permission `inspections.write`) is allowlisted on the
sidebar slot (`actions: ['jobs.recordInspection']`), so a feature form can trigger it and nothing
else can. `authorize` is the app's checklist writer rule (`canRecordEvidence`), `run` calls
`recordInspection` (the host decides what a complete inspection is), the SDK makes each call
idempotent per key and reports it to `onAudit`. The form's submit goes to `/api/eachform/submit`:
the SDK re-resolves the panel through the runtime, checks the values against the form and the
collection, checks that the panel still renders for this user (`jobs.get`'s access rule),
authorizes the action, saves the record (compare-and-set on its version: a stale form is a 409),
then runs the action and returns the refreshed panel.

**Mandatory guard through a fleet (ADR-0021).** With `EACHFORM_GUARD_FLEET="a=<url>,b=<url>"`
(same key as `EACHFORM_RUNTIME_*`), an organization with a `guard_enforcement` row (migration 0008) completes jobs only through the fleet: `completeJob` reads the row, refuses unless it is
`open`, evaluates on the job's member (fixed per job), then locks the row `FOR SHARE` and commits
only if the state, generation floor and guard set are unchanged and the member's evaluation
receipt proves the active guard set ran for exactly this request, since the member last attested
readiness (`src/server/eachform/guard-enforcement.ts`). The receipt is recorded with the
completion. Operators move the state with `pnpm guard-rollout` (`stage`, `attest`, `activate`,
`suspend`, `status`, `check-receipt`; `--help`): a refused activation leaves the organization
`blocked` with the reasons, and `suspend` blocks completions with only the database reachable.
Organizations without a row keep the plain guard call.

**Form components.** `src/ui/eachform-components.tsx` also maps `Form`, `Checkbox`, `Input`,
`Button` and `SubmitStatus` to the app's styles, keeping the SDK's accessibility contract (labels,
`aria-invalid`/`aria-describedby`, alert/status roles, focus by id).

## How it fits together

```
app/                         Next.js routes
  login/                     sign-in page + loginAction (server action)
  (app)/layout.tsx           signed-in shell (requires a session)
  (app)/jobs/page.tsx        job list
  (app)/jobs/[id]/page.tsx   job details: main column + <aside> sidebar, photos, Complete button
  (app)/jobs/[id]/actions.ts completeJobAction (server action)
  api/jobs/...               REST route handlers (thin wrappers over src/server/api)
  api/eachform/slots/        same-origin slot route for feature panels
  api/eachform/submit/       same-origin submit route for feature forms
src/server/                  server-only code (`import 'server-only'`)
  eachform.ts, eachform/     Eachform contract (resource, action, hook, slot, storage) and the guard call
  audit/                     action audit log (onAudit)
  auth/                      sessions, API tokens, password hashing, request authentication
  db/                        Drizzle schema, pool, migration runner, seed
  jobs/complete-job.ts       completeJob(actor, jobId): the only way a job gets completed
  jobs/evidence.ts           checklist (incl. recordInspection), approval and photo records, evidence reads
  jobs/complete-jobs-batch.ts  the batch command
  jobs/queries.ts            list/detail reads scoped to the actor
src/ui/                      formatting, status badge, feature slot and its host components
src/scripts/                 CLI entry points (migrate, seed, complete-jobs, create-api-token,
                             export-contract, guard-rollout)
eachform/                    exported contract + the runtime's local installation config
migrations/                  SQL migrations, applied in order and recorded in schema_migrations
```

`completeJob` opens a transaction, loads the job `FOR UPDATE` scoped to the actor's
organization, checks access and status, runs the `job.beforeComplete` guard, and marks it
completed. Concurrent completions of one
job serialize on the row lock; the loser gets "already completed". All three entry points call it:

1. **Web UI:** the Complete button posts `completeJobAction`, which resolves the actor from the
   session cookie (`requireActor`).
2. **REST API:** `POST /api/jobs/{id}/complete` resolves the actor with `authenticateRequest`
   (bearer API token, or session cookie plus a same-origin check).
3. **Batch:** `complete-jobs --tenant <external id> --user <email> [--file ids.txt] <job-id>...`
   resolves the member from the database and completes the jobs one by one. Exit status is 1 if
   any job failed.

## REST API

Authenticate with `Authorization: Bearer <token>`. Browser requests can use the session cookie
instead; for `POST` they must then send an `Origin` matching the host (CSRF protection).

| Method and path                               | Response                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/jobs`                               | `{ jobs: [...] }`: jobs visible to the caller                                                                                                                 |
| `GET /api/jobs/{id}`                          | `{ job: { ..., photos: [...] } }`, 404 if not visible                                                                                                         |
| `POST /api/jobs/{id}/complete`                | `{ job }`; 404 `job_not_found`, 409 `job_already_completed`, 422 `completion_blocked` with `reasons`, 503 `completion_unavailable`, 401, 403 (CSRF)           |
| `POST /api/jobs/{id}/checklist`               | `{ checklist: { by, at } }`: marks the inspection checklist complete; 404, 409                                                                                |
| `POST /api/jobs/{id}/approval`                | `{ approval: { by, at } }`: supervisor approval; 403 `approval_forbidden` for technicians, 404, 409                                                           |
| `POST /api/jobs/{id}/photos/{photoId}/verify` | `{ photo: { id, verified, verifiedBy, verifiedAt } }`: supervisors and admins; 403 `photo_verification_forbidden`, 404 `job_not_found`/`photo_not_found`, 409 |

```sh
curl -X POST -H 'Authorization: Bearer fst_dev_acme_tech1' \
  http://localhost:3000/api/jobs/job_acme_commercial_high/complete
```

## Sessions

Signing in creates a random 256-bit session token. The browser gets it in the `fs_session`
cookie (httpOnly, SameSite=Lax, Secure in production, 7 days); the `sessions` table stores its
sha256 with the user and the organization picked at sign-in (the user's first membership). Every
request reloads the membership, so role changes and removals apply immediately. Server actions
rely on Next.js's built-in Origin/Host check.

## Tests

- `mise run check` runs the unit tests (`*.test.ts`) through the root Vitest config, without
  Postgres, plus lint, `tsc -b` and `next build`.
- `mise run refapp:test` runs everything with this directory's `vitest.config.ts`, including
  `*.db.test.ts` (completion permissions, cross-tenant access, state transitions, row-lock
  races, REST auth/RBAC/CSRF, sessions and tokens, the batch command and script, the inspection
  service, the audit log, and `eachform/inspection.db.test.ts`: the checklist form submitted
  through the submit route with the feature's real tree and storage, against Postgres feature
  storage). It drops and re-migrates the `fieldservice_test` schemas (`public`, `eachform`) once
  per run and reseeds before each test, and
  refuses to touch a database whose name doesn't end in `_test`. Guard calls go to the SDK's
  fake runtime (`@eachform/server/testing`, set up in `src/test/eachform-env.ts`; it checks
  signatures and MACs its answers like the real one) that each test can make allow, deny, fail,
  answer 401/503 or impersonate; `eachform.db.test.ts` also checks the contract file and that
  the hook schema accepts and rejects every protocol fixture like the reference schema.
- `mise run e2e` (`tests/e2e`) runs the exit-gate tests against the real runtime, the built app
  and Chromium.

## Tooling notes

- **TypeScript 7:** Next.js 16.4 type-checks during `next build` by running the `tsc` CLI
  (`experimental.useTypeScriptCli`, on by default), so it works with TypeScript 7's native
  compiler and needs no `ignoreBuildErrors`. `tsc -b` from the repo root is still the main
  type-check.
- **Node type stripping:** the scripts run `.ts` files directly with Node
  (`node --conditions=react-server …`; the condition makes `server-only` importable outside
  Next.js). `erasableSyntaxOnly` keeps the code compatible with that.
- **@eachform packages:** Next.js 16 builds with Turbopack, which can't use the workspace's
  `@eachform/source` export condition, so the app imports the packages' built `dist/` (`mise run
  sdk:build`; `ts:refapp` depends on `ts:typecheck`). Scripts and tests load the TS sources with
  `--conditions=@eachform/source`. Checked again in DX1 (Next.js 16.4.6): Turbopack has no
  custom resolve conditions (`turbopack.resolveAlias` only knows `browser`), and
  `transpilePackages` doesn't change which export is picked. Aliasing every entry point
  (`@eachform/server`, `/tls`, `@eachform/react`, `@eachform/protocol`, `/signing`) to its `src/`
  file does bundle, but it copies each package's exports map into `next.config.ts` (a missed
  subpath silently falls back to a stale `dist/`), `next build`'s type check still needs the
  referenced projects' declarations from `tsc -b` (TS6305 otherwise), and the app would no
  longer run what a vendor installs. So the app keeps consuming `dist/`.
- **No sharp:** `next/image` optimization is off, and pnpm skips Next.js's optional `sharp`
  dependency (`ignoredOptionalDependencies`).
