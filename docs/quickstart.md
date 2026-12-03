# Quickstart

> **Status (Phase 1):** this is the API the reference app (`apps/reference-field-service`) uses
> today, inside this monorepo. The packages are not published yet (`workspace:*` only), the
> `adaptive` CLI (`init`, `dev`, `contracts export/check`) does not exist yet, and installations
> come from a local file instead of the control plane. Names may still change. The first
> integration and what it cost are in [phase1/integration-report.md](phase1/integration-report.md).

An integration has three parts: register a small contract on your server, put the guard inside
the operation it protects, and render a slot. You can adopt UI only, hooks only, or both.

## 1. The runtime sidecar

The runtime is a separate Rust process next to your backend on a private network
([ADR-0003](adr/0003-local-data-plane-runtime-sidecar.md), `infra/runtime/README.md`). You don't
install Rust in your app. Only your backend talks to it, with HMAC-signed requests; browsers
never do.

```sh
echo "ADAPTIVE_RUNTIME_KEYS=dev-1:$(openssl rand -hex 32)" >> .env   # runtime accepts it, backend signs with it
mise run runtime:image                                             # adaptive-runtime:dev
```

In Phase 1 the runtime reads a local `adaptive.local.json`: your exported contract, the feature
bundles, and which tenant has which feature with which grants. The reference app's is
`apps/reference-field-service/adaptive/adaptive.local.json`; `mise run refapp:runtime:up`
assembles it with the bundle and starts the container.

## 2. Register a contract (server only)

```ts
// src/server/adaptive.ts
import 'server-only';
import {
  authorized,
  createAdaptiveServer,
  jsonSchema,
  protocolSchema,
  runtimeFromEnv,
  type InferValue,
} from '@adaptive/server';

export const adaptive = createAdaptiveServer({
  appId: 'app_fieldservice',
  environment: 'development',
  // ADAPTIVE_RUNTIME_URL (e.g. http://127.0.0.1:7171, never sent to browsers), _KEY_ID, _SECRET.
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

adaptive.resource('jobs.get', {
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

export const beforeComplete = adaptive.hook('job.beforeComplete', {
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

adaptive.slot('job.details.sidebar', {
  version: '1.0.0',
  description: 'Sidebar of the job page. The context is a hint; the job is re-resolved.',
  context: JobRef,
  permissions: ['jobs.read'],
  resources: ['jobs.get'], // host-side allowlist
});
```

Export the contract for the runtime and commit it:
`const { digest } = await adaptive.writeContract('adaptive/contracts/app.contract.json')` (the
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

**Testing.** `@adaptive/server/testing` starts a fake runtime that checks signatures and MACs
its answers like the real one; pick each decision per call and read the envelopes it received:

```ts
import { decisions, startFakeRuntime } from '@adaptive/server/testing';
const runtime = await startFakeRuntime(); // set ADAPTIVE_RUNTIME_URL/_KEY_ID/_SECRET from runtime.config
runtime.decide = () => decisions.denied('3 verified photos required');
expect(runtime.calls[0]?.input).toEqual(expectedSnapshot);
```

## 4. Render a slot

Mount the SDK's same-origin route:

```ts
// app/api/adaptive/slots/route.ts (Next.js)
import { adaptive } from '../../../../src/server/adaptive.ts';
export async function POST(request: Request): Promise<Response> {
  return adaptive.handleSlotRequest(request);
}
```

Render the slot where it belongs, straight from a server component:

```tsx
// app/jobs/[id]/page.tsx
import { AdaptiveSlot } from '@adaptive/react';

import { hostComponents } from '../../../src/ui/adaptive-components.tsx'; // a 'use client' module

<AdaptiveSlot name="job.details.sidebar" context={{ jobId: job.id }} components={hostComponents} />;
```

`hostComponents` maps `Stack`, `Text`, `Badge`, `Alert`, `KeyValue` and the per-panel `Panel`
wrapper to your design system; it must come from a `'use client'` module. With no feature
installed the slot renders nothing; an invalid panel shows a fallback with a diagnostic id and the
page keeps working.

The route checks the `x-adaptive-request: 1` header, `Sec-Fetch-Site` and that `Origin` is one of
`slotRoute.allowedOrigins`. Open the app at exactly that origin (`localhost` and `127.0.0.1` are
different origins); otherwise the route answers 403, the slot stays empty, and the server logs
`adaptive.slot.origin_rejected` with the received and expected origin.

## 5. Contracts in CI (planned)

`adaptive contracts export` / `check` are not implemented yet. Today: export with
`adaptive.writeContract()`, commit the file, and fail CI on drift as the reference app does. A
digest change only tells you that something changed, not whether it is compatible
([threat model](threat-model.md), [ADR-0008](adr/0008-versioning-revocation-offline-policy.md)).

## Where code and data go

- **Your backend and the runtime sidecar** (your network): tenant data, guard inputs and feature
  records. Resource data is resolved by your backend; the runtime never calls your resources.
- **Our control plane** (Phase 3): contract schemas, feature source, signed artifacts and
  installation state. Phase 1 uses a local installation file instead.
- **The browser:** your page plus validated UI trees and the resource data your resolvers
  returned. It holds no runtime or admin credentials and never sees the runtime's URL.
