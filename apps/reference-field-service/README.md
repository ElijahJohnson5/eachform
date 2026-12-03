# FieldOps: reference field-service app

A deliberately ordinary multi-tenant field-service SaaS (spec §12): organizations, technicians,
supervisors, jobs and job photos, with a web UI, a REST API and a batch script. It has no
extension points. The Phase 1 integration starts from the `ref-app-baseline` tag so the
integration effort can be measured against it.

**Stack:** Next.js 16.4 (App Router, server actions, route handlers), React 19.3, TypeScript 7,
Postgres 18 through Drizzle ORM 0.45 on node-postgres 8.23, Tailwind CSS 4.3, Vitest 5. Exact
versions are pinned in the `catalog:` in `pnpm-workspace.yaml`.

## Run it

```sh
mise run infra:up        # shared Postgres (creates the fieldservice and fieldservice_test DBs)
mise run refapp:seed     # apply migrations, then replace all data with the demo data below
mise run refapp:dev      # applies pending migrations, then next dev on http://localhost:3000
```

The tasks set `DATABASE_URL` from the repo-root `.env` (`FIELDSERVICE_DB_PASSWORD`,
`POSTGRES_PORT`). To run the package scripts by hand, export
`DATABASE_URL=postgres://fieldservice:fieldservice@127.0.0.1:54320/fieldservice` first.

| Task                                                                            | What                                                               |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `mise run refapp:dev`                                                           | Development server (`PORT` to change the port)                     |
| `mise run refapp:migrate`                                                       | Apply pending `migrations/*.sql`                                   |
| `mise run refapp:seed`                                                          | Migrate, then reset the development data to the demo data          |
| `mise run refapp:complete-jobs -- --tenant tenant-a --user <email> <job-id>...` | Batch completion                                                   |
| `mise run refapp:test`                                                          | All tests, including Postgres ones (resets `fieldservice_test`)    |
| `mise run ts:refapp`                                                            | Production build (`next build`, also type-checks); part of `check` |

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
- The organization and user always come from the session or API token, never from the request.

## How it fits together

```
app/                         Next.js routes
  login/                     sign-in page + loginAction (server action)
  (app)/layout.tsx           signed-in shell (requires a session)
  (app)/jobs/page.tsx        job list
  (app)/jobs/[id]/page.tsx   job details: main column + <aside> sidebar, photos, Complete button
  (app)/jobs/[id]/actions.ts completeJobAction (server action)
  api/jobs/...               REST route handlers (thin wrappers over src/server/api)
src/server/                  server-only code (`import 'server-only'`)
  auth/                      sessions, API tokens, password hashing, request authentication
  db/                        Drizzle schema, pool, migration runner, seed
  jobs/complete-job.ts       completeJob(actor, jobId): the only way a job gets completed
  jobs/complete-jobs-batch.ts  the batch command
  jobs/queries.ts            list/detail reads scoped to the actor
src/scripts/                 CLI entry points (migrate, seed, complete-jobs, create-api-token)
migrations/                  SQL migrations, applied in order and recorded in schema_migrations
```

`completeJob` opens a transaction, loads the job `FOR UPDATE` scoped to the actor's
organization, checks access and status, and marks it completed. Concurrent completions of one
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

| Method and path                 | Response                                                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/jobs`                 | `{ jobs: [...] }`: jobs visible to the caller                                                                                                       |
| `GET /api/jobs/{id}`            | `{ job: { ..., photos: [...] } }`, 404 if not visible                                                                                               |
| `POST /api/jobs/{id}/complete`  | `{ job }`; 404 `job_not_found`, 409 `job_already_completed`, 422 `completion_blocked` with `reasons`, 503 `completion_unavailable`, 401, 403 (CSRF) |
| `POST /api/jobs/{id}/checklist` | `{ checklist: { by, at } }`: marks the inspection checklist complete; 404, 409                                                                      |
| `POST /api/jobs/{id}/approval`  | `{ approval: { by, at } }`: supervisor approval; 403 `approval_forbidden` for technicians, 404, 409                                                 |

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
  races, REST auth/RBAC/CSRF, sessions and tokens, the batch command and script). It drops and
  re-migrates the `fieldservice_test` schema once per run and reseeds before each test, and
  refuses to touch a database whose name doesn't end in `_test`.

## Tooling notes

- **TypeScript 7:** Next.js 16.4 type-checks during `next build` by running the `tsc` CLI
  (`experimental.useTypeScriptCli`, on by default), so it works with TypeScript 7's native
  compiler and needs no `ignoreBuildErrors`. `tsc -b` from the repo root is still the main
  type-check.
- **Node type stripping:** the scripts run `.ts` files directly with Node
  (`node --conditions=react-server …`; the condition makes `server-only` importable outside
  Next.js). `erasableSyntaxOnly` keeps the code compatible with that.
- **No sharp:** `next/image` optimization is off, and pnpm skips Next.js's optional `sharp`
  dependency (`ignoredOptionalDependencies`).
