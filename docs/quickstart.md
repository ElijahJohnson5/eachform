# Quickstart

> **Workspace preview:** Eachform SDK packages are private workspace packages. The current CLI
> supports provider contract registration and activation, feature builds and installs.
> The commands in the quickstart use the monorepo's pinned toolchain.
>
> **Installing outside the monorepo:** the packages are not on a registry yet. Pack them with
> `pnpm -C packages/<dir> pack` (the tarballs have built JS and types and resolved dependency
> versions) and install the tarballs with any package manager. List `@eachform/protocol` as a
> `file:` dependency next to `@eachform/server` and `@eachform/react`, and pin it with npm
> `overrides` (`"@eachform/protocol": "$@eachform/protocol"`), so that the package manager never
> looks it up on the public registry. `examples/independent-host` is a minimal Level 1 host set
> up this way. **Local runtime without Rust:** `mise run devkit:pack` builds a dev kit (runtime
> image archive, SDK tarballs, demo fixture, checksums). The app pins it in `eachform.dev.json`,
> and `eachform dev up` starts the runtime in Docker; see that example's README.
> `mise run onboarding:smoke` follows the README in a copy outside the repository. Results:
> `docs/phase0/m2-sdk-onboarding-trial.md` and `docs/phase0/m2-slice2-onboarding.md`.

An integration has three parts: register a small contract on your server, put the guard inside
the operation it protects, and render a slot. You can adopt UI only, hooks only, or both. For
features that keep data and let users change something in your app, add feature storage and an
action (section 5).

## Connect Eachform Studio in FieldOps

The reference host runs Studio through its existing administrator session at `/studio`.
Studio's server-side broker and capability check use the control plane directly. A guard runtime
is only needed for existing runtime-backed panels and guarded FieldOps operations.

1. In Eachform Console, select the app environment. Map the FieldOps tenant using its existing
   external tenant ID, and opt it in to Studio. Issue a Studio broker under the environment's
   credentials page. This is separate from a CLI, build-worker or runtime credential.
2. In the FieldOps server environment, set `EACHFORM_STUDIO_URL` to the management base URL and
   `EACHFORM_STUDIO_BROKER_TOKEN` to that broker's token. Set `APP_ORIGIN` to the exact browser
   origin. HTTPS uses the existing TLS policy. For a private CA, set `EACHFORM_STUDIO_CA_FILE`
   to a PEM bundle. Plain HTTP is limited to development loopback addresses.
3. Sign in to FieldOps as an administrator, open **Eachform Studio**, and check the active
   contract status. Save the sample draft and confirm the reported revision. Save again to
   verify the same revision is reused. Use a second mapped, opted-in tenant to confirm a
   separate draft. Removing eligibility or revoking the broker stops new Studio operations.

This slice accepts the repository's fixture through the scoped draft registry. The build and
publish workflow still uses provider-owned features. Keep broker credentials in the host's
server environment. The browser calls only `/api/eachform/studio` using its existing session.

## 1. The runtime sidecar

The runtime is a separate Rust process next to your backend on a private network
([ADR-0003](adr/0003-local-data-plane-runtime-sidecar.md), `infra/runtime/README.md`). You don't
install Rust in your app. Only your backend talks to it, with HMAC-signed requests; browsers
never do.

```sh
echo "EACHFORM_RUNTIME_KEYS=dev-1:$(openssl rand -hex 32)" >> .env   # runtime accepts it, backend signs with it
mise run runtime:image                                             # eachform-runtime:dev
```

In Phase 1 the runtime reads a local `eachform.local.json`: your exported contract, the feature
bundles, and which tenant has which feature with which grants. The reference app's is
`apps/reference-field-service/eachform/eachform.local.json`; `mise run refapp:runtime:up`
assembles it with the bundle and starts the container.

## 2. Register a contract (server only)

```ts
// src/server/eachform.ts
import 'server-only';
import {
  authorized,
  createEachformServer,
  jsonSchema,
  protocolSchema,
  runtimeFromEnv,
  type InferValue,
} from '@eachform/server';

export const eachform = createEachformServer({
  appId: 'fieldservice',
  environment: 'development',
  // EACHFORM_RUNTIME_URL (e.g. http://127.0.0.1:7171, never sent to browsers), _KEY_ID, _SECRET.
  // None set: undefined, and every guard fails closed (`not_configured`); fine for a build or a
  // contract export. The SDK warms its connection itself; no warm-up code needed.
  runtime: runtimeFromEnv(),
  // Tenant and actor from YOUR verified session; null when there is none. Never from the body.
  // `host` is your own user object, handed to your resolvers and never sent anywhere.
  resolveContext: async (request) => {
    const auth = await authenticateRequest(request); // your existing auth
    return auth.ok
      ? {
          tenantId: auth.actor.tenantExternalId,
          actor: { id: auth.actor.userId, roles: [auth.actor.role] },
          host: auth.actor,
        }
      : null;
  },
  // Your app's public origin, exactly as the browser sends `Origin`.
  slotRoute: { allowedOrigins: [process.env.APP_ORIGIN!] },
  permissions: { 'jobs.read': { description: 'Read a job of the current organization.' } },
});

// Write a shape once: the TypeScript type is inferred from the schema (or use Zod 4).
const JobRef = jsonSchema({
  type: 'object',
  required: ['jobId'],
  additionalProperties: false,
  properties: { jobId: { type: 'string', maxLength: 128 } },
});

eachform.resource('jobs.get', {
  version: '1.0.0',
  description: 'One job the signed-in user can see.',
  input: JobRef,
  output: JobViewSchema,
  permissions: ['jobs.read'],
  // Your own access rule with your own user object. Exactly `true` or `authorized(value)`
  // allows; `authorized(job)` hands the job to `resolve`, so it is read once.
  authorize: async ({ host, input }) => {
    const job = await getJobForActor(host, input.jobId);
    return job === null ? false : authorized(job);
  },
  resolve: ({ authorized: job }) => toJobView(job),
});

export const beforeComplete = eachform.hook('job.beforeComplete', {
  version: '1.0.0',
  description: 'Runs inside completeJob, with the job row locked.',
  // A protocol schema as it is: the SDK bundles its `$ref`s into the contract.
  input: protocolSchema('job.beforeComplete@1.0.0.input'),
  mode: 'guard',
  failurePolicy: 'deny',
  deadlineMs: 100,
  // Your API's codes on the errors `assertAllowed` throws (not part of the contract).
  errorCodes: { denied: 'completion_blocked', unavailable: 'completion_unavailable' },
});

eachform.slot('job.details.sidebar', {
  version: '1.0.0',
  description: 'Sidebar of the job page. The context is a hint; the job is re-resolved.',
  context: JobRef,
  permissions: ['jobs.read'],
  resources: ['jobs.get'], // host-side allowlist
});
```

Export the contract for the runtime and commit it:
`const { digest } = await eachform.writeContract('eachform/contracts/app.contract.json')` (the
reference app's `mise run refapp:contract`; `refapp:contract-check` fails on drift).

## 3. Guard the authoritative operation

Put the guard **inside the service that commits the change**, so web, API and batch callers all
go through it. Build the snapshot from your own verified records, inside the transaction, after
your own checks:

```ts
// completeJob(actor, jobId)
return db.transaction(async (tx) => {
  const job = await loadAndLockJob(tx, actor.tenantId, jobId); // SELECT … FOR UPDATE
  assertCanComplete(actor, job); // your rules run first; a guard can only add a denial
  const evidence = await readJobEvidence(tx, job); // host records, read under the lock
  await beforeComplete.assertAllowed(
    { job: toCompletionJob(job), evidence: toSnapshot(evidence) },
    { context: trustedContextFor(actor) }, // same shape resolveContext returns
  );
  return markComplete(tx, job, actor);
});
```

`assertAllowed` throws `GuardDeniedError` (`status` 422) or `GuardUnavailableError` (503), both
`GuardBlockedError` with `code`, `detail`, `blockReasons` and `traceId`. Each entry point maps
them in a line or two:

```ts
// REST handler
if (error instanceof GuardBlockedError) return error.toResponse(); // RFC 9457 problem+json
// server action
if (error instanceof GuardDeniedError)
  return { error: 'Not yet.', reasons: error.blockReasons.map((r) => r.message) };
// CLI
if (error instanceof GuardBlockedError)
  console.log(`${jobId}\tfailed\t${error.code}\t${error.detail}`);
```

| Situation                                               | `evaluate` returns                               |
| ------------------------------------------------------- | ------------------------------------------------ |
| No feature installed for this tenant (state known)      | `allowed`: your existing logic decides           |
| All installed guards allow                              | `allowed`                                        |
| Any guard denies                                        | `denied`, with bounded `reasons` (deny wins)     |
| Guard trap, timeout or invalid output                   | `unavailable` from the runtime: block            |
| Runtime unreachable, 401 (wrong key), 503, SDK deadline | `unavailable` from the SDK: block                |
| Input doesn't match the hook schema                     | `unavailable` / `invalid_input`; nothing is sent |

While the runtime is unreachable, every tenant's guarded operation fails closed, including
tenants without features: the app can't know they have none.

**Testing.** `@eachform/server/testing` starts a fake runtime that checks signatures and MACs
its answers like the real one; pick each decision per call and read the envelopes it received:

```ts
import { decisions, startFakeRuntime } from '@eachform/server/testing';
const runtime = await startFakeRuntime(); // set EACHFORM_RUNTIME_URL/_KEY_ID/_SECRET from runtime.config
runtime.decide = () => decisions.denied('3 verified photos required');
expect(runtime.calls[0]?.input).toEqual(expectedSnapshot);
```

## 4. Render a slot

Mount the SDK's same-origin route:

```ts
// app/api/eachform/slots/route.ts (Next.js)
import { eachform } from '../../../../src/server/eachform.ts';
export async function POST(request: Request): Promise<Response> {
  return eachform.handleSlotRequest(request);
}
```

Render the slot where it belongs, straight from a server component:

```tsx
// app/jobs/[id]/page.tsx
import { EachformSlot } from '@eachform/react';

import { hostComponents } from '../../../src/ui/eachform-components.tsx'; // a 'use client' module

<EachformSlot name="job.details.sidebar" context={{ jobId: job.id }} components={hostComponents} />;
```

`hostComponents` maps `Stack`, `Text`, `Badge`, `Alert`, `KeyValue` and the per-panel `Panel`
wrapper to your design system; it must come from a `'use client'` module. With no feature
installed the slot renders nothing; an invalid panel shows a fallback with a diagnostic id and the
page keeps working.

The route checks the `x-eachform-request: 1` header, `Sec-Fetch-Site` and that `Origin` is one of
`slotRoute.allowedOrigins`. Open the app at exactly that origin (`localhost` and `127.0.0.1` are
different origins); otherwise the route answers 403, the slot stays empty, and the server logs
`eachform.slot.origin_rejected` with the received and expected origin.

## 5. Feature storage, actions and forms

Features may keep their own records (a checklist's answers, a draft) and offer forms in their
panels. You provide two things.

**Storage, in your database.** Pass an adapter; the SDK scopes every key to app, environment,
tenant (from `resolveContext`) and feature, validates records against the feature's collection
schemas and versions them. Postgres, Redis, SQLite and in-memory adapters ship with the SDK
(`packages/server-sdk/README.md`, "Feature storage").

```sql
-- a migration: exactly postgresStorageSql({ schema: 'eachform' }) from @eachform/server/storage/postgres
CREATE SCHEMA IF NOT EXISTS "eachform";
CREATE TABLE IF NOT EXISTS "eachform"."feature_storage" (
  key text COLLATE "C" NOT NULL PRIMARY KEY CHECK (key <> '' AND octet_length(key) <= 1024),
  value bytea NOT NULL CHECK (octet_length(value) <= 131072),
  version bigint NOT NULL CHECK (version >= 1)
);
```

```ts
import { postgresStore } from '@eachform/server/storage/postgres';

export const eachform = createEachformServer({
  // ...as above
  // Your pool (here created on first use, since builds import this module without a database).
  storage: postgresStore({
    pool: {
      query: (text, values) => getPool().query(text, values),
      connect: () => getPool().connect(),
    },
    schema: 'eachform',
  }),
  // Required for actions: one event per call (actor, action, trigger, outcome, input digest).
  onAudit: (event) => auditLog.insert(event),
});
```

In production give the schema its own login role (`USAGE` on `eachform`, DML on the table) and a
second pool. Feature data is never authoritative: guards don't see it, and your app shouldn't
decide anything from it.

**Actions, your code.** An action is the only way a feature changes your app. You authorize it
with your own rule and run it with your own service; the SDK validates input and output, makes
each call idempotent per key and audits it. A slot lists the actions its panels may trigger.

```ts
export const recordInspection = eachform.action('jobs.recordInspection', {
  version: '1.0.0',
  description: 'Records an installation inspection; all items confirmed completes the checklist.',
  input: jsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['jobId', 'panelsSecured', 'wiringChecked', 'labelsApplied'],
    properties: {
      jobId: { type: 'string', maxLength: 128 },
      panelsSecured: { type: 'boolean' },
      wiringChecked: { type: 'boolean' },
      labelsApplied: { type: 'boolean' },
    },
  }),
  output: jsonSchema({
    type: 'object',
    additionalProperties: false,
    required: ['checklistComplete'],
    properties: { checklistComplete: { type: 'boolean' } },
  }),
  permissions: ['inspections.write'],
  authorize: ({ host, input }) => canRecordEvidence(host, input.jobId), // exactly true allows
  run: async ({ host, input: { jobId, ...items } }) => ({
    checklistComplete: (await recordInspectionService(host, jobId, items)) !== null,
  }),
});

eachform.slot('job.details.sidebar', {
  // ...as above, plus the action's permission and the allowlist
  permissions: ['jobs.read', 'inspections.write'],
  resources: ['jobs.get'],
  actions: ['jobs.recordInspection'],
});
```

Mount the submit route next to the slot route; `<EachformSlot>` posts forms there by itself:

```ts
// app/api/eachform/submit/route.ts
export async function POST(request: Request): Promise<Response> {
  return eachform.handleSubmitRequest(request);
}
```

The route re-resolves the panel through the runtime, validates the values, checks that the panel
still renders for this user (your resources' `authorize`), authorizes the action, saves the
record (a stale version is a 409 the form shows as "changed elsewhere"), runs the action and
returns the refreshed panel. If your design system should style the form, map `Form`, `Checkbox`,
`Input`, `Select`, `Button` and `SubmitStatus` in your host components (labels and ARIA as in
`packages/react-sdk/README.md`).

The feature side (its `feature-storage` collections, the form with `saveRecord` and `thenAction`,
`requires.actions`) is in `examples/features/installation-compliance/`. The installation must
grant the action's permission.

## 6. Contracts in CI (planned)

`eachform contracts export` / `check` are not implemented yet. Today: export with
`eachform.writeContract()`, commit the file, and fail CI on drift as the reference app does. A
digest change only tells you that something changed, not whether it is compatible
([threat model](threat-model.md), [ADR-0008](adr/0008-versioning-revocation-offline-policy.md)).

## Where code and data go

- **Your backend and the runtime sidecar** (your network): tenant data, guard inputs and feature
  records (in your database, through the storage adapter; the runtime is stateless). Resource
  data is resolved and actions run by your backend; the runtime never calls your resources.
- **Our control plane** (Phase 3): contract schemas, feature source, signed artifacts and
  installation state. Phase 1 uses a local installation file instead.
- **The browser:** your page plus validated UI trees and the resource data your resolvers
  returned. It holds no runtime or admin credentials and never sees the runtime's URL.
