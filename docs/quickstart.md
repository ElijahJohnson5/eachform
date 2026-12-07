# Quickstart

Add Eachform to an app in levels. Each level is useful on its own; stop at the one you need.

| Level | What your customers' admins get                                     | What you add                                             |
| ----- | ------------------------------------------------------------------- | -------------------------------------------------------- |
| 1     | Panels in the slots you choose, built in Studio from data you allow | `resolveUser`, read resources, slots, the local runtime  |
| 2     | Whole feature pages that keep their own records                     | A page surface and a storage adapter                     |
| 3     | Features that change something in your app                          | Actions (your code) and an audit sink                    |
| 4     | Rules that can stop an operation (guards)                           | A guard hook in your service; optionally a runtime fleet |

The loop is the same at every level:

```sh
npx eachform init           # shows what it would add; --apply writes it
# fill in resolveUser (one function)
npx eachform link           # pick the app and environment (logs in if needed)
npx eachform dev            # local runtime, contract synced to your dev environment
npx eachform doctor         # checks every part; each problem has an EF code and a fix
```

> **Workspace preview.** The packages are not on a registry yet. Pack them with
> `pnpm -C packages/<dir> pack` (`protocol`, `server-sdk`, `react-sdk`, `cli`) and install the
> tarballs; list `@eachform/protocol` as a `file:` dependency too and pin it with npm `overrides`
> (`"@eachform/protocol": "$@eachform/protocol"`) so the package manager never looks it up on the
> public registry. `docs/phase4/e7b-cli-evidence.md` records doing exactly this in a fresh
> `create-next-app`. The local runtime comes from a dev kit (`mise run devkit:pack` in this
> repository: runtime image archive, SDK tarballs, checksums); `eachform dev` finds it in
> `./eachform-devkit`, `$EACHFORM_DEVKIT` or `"dev": { "kit": … }` in `eachform.json`.

**The runtime sidecar is needed from Level 1 on.** Slots and pages are resolved by a small Rust
process next to your backend on a private network ([ADR-0003](adr/0003-local-data-plane-runtime-sidecar.md)):
only your backend talks to it, with signed requests; browsers never do. You don't build it or
install Rust: `eachform dev` runs it in Docker from the dev kit, and production runs the same
image ([`infra/runtime/README.md`](../infra/runtime/README.md)). Studio itself talks to the control
plane, not the runtime.

## Level 1: a slot, a read resource and Studio

### 1. `eachform init`

Run it in your app's directory. It detects a Next.js App Router app (anything else gets a Fetch
handler to mount yourself) and your package manager, and lists what it would write:

```text
eachform init: Next.js App Router app (pnpm, routes in src/app/) in /work/shop

Files it would write:
  + eachform.json                                  project file: app, environment, server module, exports
  + src/eachform/server.ts                         your server module: fill in resolveUser
  + src/app/api/eachform/[...eachform]/route.ts    one route for slots, pages, forms and Studio
  ~ .gitignore                                     add .eachform/ (the local runtime key and settings)
Dependencies:
  pnpm add @eachform/server @eachform/react server-only
```

`npx eachform init --apply` writes them. It never replaces a file that differs without asking.
The route is the whole HTTP surface; you never write another:

```ts
// src/app/api/eachform/[...eachform]/route.ts
import { eachform } from '../../../../eachform/server';

export const GET = eachform.handler;
export const POST = eachform.handler;
```

### 2. Fill in `resolveUser`

The generated server module has one function left to you: who is signed in, from **your**
verified session. Return the tenant (organization) id, the user id and their role, or `null`.
Never take them from anything the browser sends.

```ts
// src/eachform/server.ts
import 'server-only';
import { createEachformServer, projectConfig } from '@eachform/server';

export const eachform = createEachformServer({
  ...projectConfig(), // app, environment and origin from eachform.json; runtime from the env
  resolveUser: async (request) => {
    const session = await getSession(request.headers.get('cookie')); // your existing auth
    return session ? { tenantId: session.orgId, id: session.userId, role: session.role } : null;
  },
  // Studio: admins (role "admin") change the app for their organization; who may publish live:
  studio: { canPublish: (user) => user.role === 'admin' },
});
```

`resolveUser` may also return `host` (your own user object): it is handed to your resolvers and
never sent anywhere. `projectConfig()` reads `eachform.json`; `EACHFORM_APP`,
`EACHFORM_ENVIRONMENT` and `APP_ORIGIN` override it per deployment, and the runtime connection
comes from `EACHFORM_RUNTIME_URL`, `_KEY_ID` and `_SECRET` (`eachform dev` writes them to
`.eachform/dev.env`).

### 3. `eachform link`

```sh
npx eachform link --app shop --env development
```

On a terminal it asks for the management URL and a CLI token (from the Console, without echo)
if you are not logged in, checks that the app and environment exist and writes them into
`eachform.json`. Create the app and environment in the Console first: the CLI cannot create them
yet.

### 4. What features may read, and where they appear

Register read resources (your access rule, your query) and the slots that may show panels:

```ts
import { authorized, jsonSchema } from '@eachform/server';

const ProjectRef = jsonSchema({
  type: 'object',
  required: ['projectId'],
  additionalProperties: false,
  properties: { projectId: { type: 'string', maxLength: 64 } },
});

eachform.resource('projects.get', {
  version: '1.0.0',
  description: 'One project the signed-in user can see.',
  input: ProjectRef,
  output: jsonSchema({
    type: 'object',
    required: ['name', 'status'],
    additionalProperties: false,
    properties: { name: { type: 'string', maxLength: 200 }, status: { enum: ['open', 'closed'] } },
  }),
  // Exactly `true` or `authorized(value)` allows; `authorized(project)` hands it to `resolve`.
  authorize: async ({ host, input }) => {
    const project = await findProject(host, input.projectId); // your own rule
    return project ? authorized(project) : false;
  },
  resolve: ({ authorized: project }) => ({ name: project.name, status: project.status }),
});

eachform.slot('project.sidebar', {
  version: '1.0.0',
  description: 'Sidebar of the project page. The context is a hint; the project is re-resolved.',
  context: ProjectRef,
  resources: ['projects.get'], // the host-side allowlist
});
```

Render the slot where it belongs, from a server component:

```tsx
import { EachformSlot } from '@eachform/react';

<EachformSlot name="project.sidebar" context={{ projectId: project.id }} />;
```

With no feature installed the slot renders nothing. Pass `components` (from a `'use client'`
module) to map `Stack`, `Text`, `Badge`, `Alert`, `KeyValue`, `Panel` and the form controls to your
design system; without it the defaults render. The route checks `x-eachform-request: 1`,
`Sec-Fetch-Site` and that `Origin` is the one in `eachform.json` (`localhost` and `127.0.0.1` are
different origins): otherwise it answers 403 and logs `eachform.slot.origin_rejected`.

### 5. `eachform dev`

```sh
npx eachform dev
```

It exports the contract and catalog from your server module into `eachform/` (commit them),
registers and activates them in your linked development environment (when you are logged in),
checks the dev kit (asking once to record its pins in `eachform.json`), starts the runtime on
`127.0.0.1:7171`, writes the runtime connection to `.eachform/dev.env`, and prints the app and
Studio URLs. Start your app with those variables (`node --env-file=.eachform/dev.env
node_modules/next/dist/bin/next dev`, or copy the lines into `.env.local`).

### 6. `eachform doctor`

```sh
npx eachform doctor --header "cookie: session=…"   # a signed-in request, to test resolveUser
```

One line per check: packages, the `server-only` guard, client components importing server code,
`resolveUser` against an anonymous and a signed-in request, the route file and whether your
running app serves it (`--url` if it is not at your origin), origins, contract and catalog
drift, component mappings, schema warnings, runtime health, Studio, and your login and linked
environment (`--offline` skips the control plane). Each failure prints an `EF` code and one fix;
it exits 1 when anything fails. Only the checks for the levels you use run.

### 7. Studio

Studio is part of Level 1: your customers' admins open it inside your app, at `/studio` behind
their existing session, and describe the panel they want. The browser talks only to
`/api/eachform/studio/*`; the SDK relays to the control plane with a broker token.

1. In the Console, select the app environment. Map your tenant using its existing external
   tenant id and opt it in to Studio. Issue a Studio broker under the environment's credentials
   page (separate from CLI, build-worker and runtime credentials).
2. In your server environment set `EACHFORM_STUDIO_URL` (the management base URL) and
   `EACHFORM_STUDIO_BROKER_TOKEN`; for a private CA, `EACHFORM_STUDIO_CA_FILE`. Plain HTTP is
   limited to loopback.
3. Mount `<EachformStudio>` from `@eachform/studio` on an admin page and sign in as an admin.
   `doctor` checks that `/api/eachform/studio/capabilities` answers.

Only users whose role is `admin` reach Studio; `studio.canPublish(user)` says who may also
publish live (others request a review, per the environment's publish policy).

### 8. CI

```sh
npx eachform check               # exit 1 when the committed exports are out of date
npx eachform check --candidate   # also classify the change: 0 compatible, 1 incompatible, 2 needs review
npx eachform check --write       # update the committed exports locally (no control plane)
npx eachform contracts sync      # register and activate it (asks outside development environments)
```

## Level 2: pages and feature storage

Pages let a feature add whole screens (lists, detail pages, record forms). Register a page
surface, give features a place to keep records, and render the page route.

```ts
import { postgresStore } from '@eachform/server/storage/postgres';

export const eachform = createEachformServer({
  ...projectConfig(),
  resolveUser,
  // Feature records in your database; the SDK scopes every key to app, environment, tenant and
  // feature, validates records against the feature's schemas and versions them. Postgres,
  // Redis, SQLite and in-memory adapters ship with the SDK.
  storage: postgresStore({ pool, schema: 'eachform' }),
});

eachform.pageSurface('custom.page', {
  version: '1.0.0',
  description: 'A feature page at /custom/<slug>.',
  context: jsonSchema({ type: 'object', additionalProperties: false, properties: {} }),
  resources: ['projects.get'],
  navigation: { placement: 'main', description: 'The main navigation.' },
  authorize: ({ host, tenantId }) => host.orgId === tenantId && host.role !== 'guest',
});
```

The storage table is `postgresStorageSql({ schema: 'eachform' })` from
`@eachform/server/storage/postgres`, as a migration. Render pages from one route of your own:

```tsx
// app/custom/[slug]/page.tsx
const result = await eachform.resolvePage(context, { surface: 'custom.page', slug, pageContext });
if (result.status === 'not_found') notFound();
return <EachformPage page={result.page} pageContext={pageContext} surface="custom.page" />;
```

Record forms on pages post to `/api/eachform/page-submit`, which the one route already serves.
Feature data is never authoritative: guards don't see it, and your app shouldn't decide anything
from it. Records anchored to your own entities follow your rules through access classes
(`apps/reference-field-service/src/server/eachform.ts`, `custom.page`). `doctor` fails with
`EF0190` when pages are registered without storage.

## Level 3: actions

An action is the only way a feature changes your app. You authorize it with your own rule and
run it with your own service; the SDK validates input and output, makes each call idempotent per
key and audits it.

```ts
export const eachform = createEachformServer({
  // ...as above
  onAudit: (event) => auditLog.insert(event), // required for actions: one event per call
});

eachform.action('projects.addNote', {
  version: '1.0.0',
  description: 'Adds an internal note to a project the signed-in user can see.',
  input: jsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['projectId', 'text'],
    properties: {
      projectId: { type: 'string', maxLength: 64 },
      text: { type: 'string', maxLength: 2000 },
    },
  }),
  output: jsonSchema({ type: 'object', additionalProperties: false, properties: {} }),
  permissions: ['projects.notes.write'],
  authorize: ({ host, input }) => canAddNote(host, input.projectId), // exactly true allows
  run: async ({ host, input }) => {
    await addNote(host, input.projectId, input.text);
    return {};
  },
});
```

List the action on the slots and page surfaces whose features may trigger it (`actions: [...]`).
Forms in panels post to `/api/eachform/submit` (the same one route), which re-resolves the panel,
validates the values, authorizes the action, saves the record (a stale version is a 409 the form
shows as "changed elsewhere"), runs the action and returns the refreshed panel. `doctor` fails
with `EF0191` when actions are registered without `onAudit`.

## Level 4: guards and the runtime fleet

A guard lets a feature stop an operation (job completion, an invoice) with a reason. Put it
**inside the service that commits the change**, so web, API and batch callers all go through it:

```ts
export const beforeComplete = eachform.hook('job.beforeComplete', {
  version: '1.0.0',
  description: 'Runs inside completeJob, with the job row locked.',
  input: protocolSchema('job.beforeComplete@1.0.0.input'),
  mode: 'guard',
  failurePolicy: 'deny',
  deadlineMs: 100,
  errorCodes: { denied: 'completion_blocked', unavailable: 'completion_unavailable' },
});

// completeJob(actor, jobId)
return db.transaction(async (tx) => {
  const job = await loadAndLockJob(tx, actor.tenantId, jobId); // SELECT … FOR UPDATE
  assertCanComplete(actor, job); // your rules run first; a guard can only add a denial
  const evidence = await readJobEvidence(tx, job);
  await beforeComplete.assertAllowed(
    { job: toCompletionJob(job), evidence: toSnapshot(evidence) },
    { context: { tenantId: actor.orgId, actor: { id: actor.userId, roles: [actor.role] } } },
  );
  return markComplete(tx, job, actor);
});
```

`assertAllowed` throws `GuardDeniedError` (422) or `GuardUnavailableError` (503), both
`GuardBlockedError` with `code`, `detail`, `blockReasons` and `traceId`; `error.toResponse()` is an
RFC 9457 problem response. Guards fail closed: while the runtime is unreachable every guarded
operation is blocked, including for tenants without features, unless you configure the signed
installation index (`EACHFORM_TRUST_ROOT`, `EACHFORM_ENVIRONMENT_ID`), which proves which tenants
have no guard. For availability run several runtimes and set
`EACHFORM_GUARD_FLEET="a=http://10.0.0.5:7171,b=http://10.0.0.6:7171"` (ADR-0021).

`@eachform/server/testing` starts a fake runtime that checks signatures like the real one:

```ts
import { decisions, startFakeRuntime } from '@eachform/server/testing';
const runtime = await startFakeRuntime(); // EACHFORM_RUNTIME_URL/_KEY_ID/_SECRET from runtime.config
runtime.decide = () => decisions.denied('3 verified photos required');
```

Studio shows a guarded revision as active once your app enforces it. Report the rollout with
`eachform guard-rollout report` (automatic reporting from the SDK needs a management change that
is not made yet).

## Operating features from a terminal

```sh
npx eachform ship ./features/inspection --to acme   # push, build, show, ask, approve, install
npx eachform features                               # what is installed, by feature and tenant
npx eachform status inspection                      # a feature's installations (or a build id)
npx eachform rollback inspection --tenant acme      # shows the change, asks, sends it
npx eachform help all                               # reviews, policy, suites, evidence, plan
```

Changes are shown before they are made and asked on a terminal; `--yes` skips the question and
`--digest` pins the artifact in CI (without a terminal and without `--yes` nothing changes).

`ship` warns, before it asks, about a panel or page that would never show: its slot or page
surface needs a permission the feature does not request, or that you did not `--grant`, or it
reads or writes records you did not grant with `--collection` and `--operations`. It still
installs (grants can change later); the warning says what to do, for example
`fix: Grant jobs.read. (--grant jobs.read)`. `eachform doctor` lists installed features in that
state (`EF0165`).

## A host in another language

The CLI finds your contract by loading the TS server module. A backend in another language (the
Console's is Rust) points `server` in `eachform.json` at a command instead, which prints the
server's description, contract and catalog as one JSON object:

```json
{
  "server": { "command": ["cargo", "run", "-q", "--bin", "eachform-describe"], "timeoutMs": 600000 }
}
```

`check`, `contracts sync`, `dev` and `doctor` then work as above; `doctor` skips, as not
applicable, the checks that need a TS module. The answer's format and how to write the command
are in [the CLI's README](../packages/cli/README.md#a-server-in-another-language).

## Where code and data go

- **Your backend and the runtime sidecar** (your network): tenant data, guard inputs and feature
  records (in your database, through the storage adapter; the runtime is stateless). Resource
  data is resolved and actions run by your backend; the runtime never calls your resources.
- **Our control plane:** contract schemas, the capability catalog, feature source, signed
  artifacts and installation state.
- **The browser:** your page plus validated UI trees and the resource data your resolvers
  returned. It holds no runtime or admin credentials and never sees the runtime's URL.
