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
import { createAdaptiveServer, jsonSchema, type TrustedContext } from '@adaptive/server';

export const adaptive = createAdaptiveServer({
  appId: 'app_fieldservice',
  environment: 'development',
  // Omit `runtime` and every guard fails closed (`not_configured`); fine for contract export.
  runtime: {
    url: process.env.ADAPTIVE_RUNTIME_URL!, // e.g. http://127.0.0.1:7171, never sent to browsers
    keyId: process.env.ADAPTIVE_RUNTIME_KEY_ID!,
    secret: process.env.ADAPTIVE_RUNTIME_SECRET!, // hex, >= 32 bytes
  },
  // Tenant and actor from YOUR verified session; null when there is none. Never from the body.
  resolveContext: async (request) => {
    const auth = await authenticateRequest(request); // your existing auth
    return auth.ok
      ? {
          tenantId: auth.actor.tenantExternalId,
          actor: { id: auth.actor.userId, roles: [auth.actor.role] },
        }
      : null;
  },
  permissions: { 'jobs.read': { description: 'Read a job of the current organization.' } },
});

adaptive.resource('jobs.get', {
  version: '1.0.0',
  description: 'One job the signed-in user can see.',
  input: jsonSchema<{ jobId: string }>({
    type: 'object',
    required: ['jobId'],
    additionalProperties: false,
    properties: { jobId: { type: 'string', maxLength: 128 } },
  }),
  output: JobViewSchema, // JSON Schema 2020-12 or Zod 4
  permissions: ['jobs.read'],
  // Must return exactly `true`. Use your own access rule; `context` is what resolveContext returned.
  authorize: async ({ context, input }) => (await readJob(context, input.jobId)) !== null,
  resolve: async ({ context, input }) => toJobView(await readJob(context, input.jobId)),
});

export const beforeComplete = adaptive.hook('job.beforeComplete', {
  version: '1.0.0',
  description: 'Runs inside completeJob, with the job row locked.',
  input: CompletionSnapshotSchema, // business data only; the actor travels in the context
  mode: 'guard',
  failurePolicy: 'deny',
  deadlineMs: 100,
});

adaptive.slot('job.details.sidebar', {
  version: '1.0.0',
  description: 'Sidebar of the job page. The context is a hint; the job is re-resolved.',
  context: JobRefSchema,
  permissions: ['jobs.read'],
});
```

Things the reference integration learned (details in the report):

- Schemas must be self-contained: only local `#…` `$ref`s. A schema shared through the protocol
  (`protocol/schemas/reference/…`) has to be inlined first (`src/server/adaptive/protocol-schema.ts`).
- Resolvers get `{ tenantId, actor: { id, roles }, context }`. To apply your own rules you need
  your own user object back: the reference app keeps a `WeakMap` from the context object
  `resolveContext` returned to its `Actor`.
- Export the contract for the runtime and commit it:
  `const { digest } = await adaptive.writeContract('adaptive/contracts/app.contract.json')`
  (the reference app's `mise run refapp:contract`; `refapp:contract-check` fails on drift).
- Warm the HTTP client up once per process (`await adaptive.runtimeHealth()`, e.g. in Next.js's
  `instrumentation.ts`): Node's first `fetch` alone can take longer than the 100 ms hook budget,
  and the first guarded call would then fail closed.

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
  const decision = await beforeComplete.evaluate(
    { job: toCompletionJob(job), evidence: toSnapshot(evidence) },
    { context: trustedContextFor(actor) }, // same shape resolveContext returns
  );
  if (decision.outcome === 'denied') throw new CompletionBlockedError(job.id, decision.reasons);
  if (!decision.allowed) throw new CompletionUnavailableError(job.id, decision.unavailable.kind);
  return markComplete(tx, job, actor);
});
```

(`beforeComplete.assertAllowed(...)` throws `GuardDeniedError` / `GuardUnavailableError` instead.)
Map the two errors in every entry point. The reference app uses 422 with `reasons` for a denial
(409 already meant "already completed") and 503 when no decision exists.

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

## 4. Render a slot

Mount the SDK's same-origin route:

```ts
// app/api/adaptive/slots/route.ts (Next.js)
import { adaptive } from '../../../../src/server/adaptive.ts';
export async function POST(request: Request): Promise<Response> {
  return adaptive.handleSlotRequest(request);
}
```

Create the browser client once, in a client module, and render the slot where it belongs:

```tsx
'use client';
import { AdaptiveProvider, createBrowserClient, FeatureSlot } from '@adaptive/react';

const adaptiveClient = createBrowserClient(); // POST /api/adaptive/slots, session cookie

export function JobSidebarSlot({ jobId }: { jobId: string }) {
  return (
    <AdaptiveProvider client={adaptiveClient} components={hostComponents}>
      <FeatureSlot name="job.details.sidebar" context={{ jobId }} />
    </AdaptiveProvider>
  );
}
```

In Next.js App Router this has to be a client component of your own: a server component can't
pass the client object to `AdaptiveProvider`. `hostComponents` maps `Stack`, `Text`, `Badge`,
`Alert` and `KeyValue` to your design system. With no feature installed the slot renders nothing;
an invalid panel shows a fallback with a diagnostic id and the page keeps working.

The route checks the `x-adaptive-request: 1` header, `Sec-Fetch-Site` and that `Origin` equals the
route's own origin (`request.url`). Behind a proxy, or when your framework's `request.url` differs
from what the browser uses (Next.js dev: `localhost`), set `slotRoute.allowedOrigins`, or the route
answers 403 and slots silently stay empty.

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
