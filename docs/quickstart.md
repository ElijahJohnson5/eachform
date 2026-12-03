# Quickstart (proposed)

> **Proposed API — not implemented yet.** Nothing on this page works today. It shows the
> integration we intend to build (spec §4.1, §4.3) so that it can be reviewed before Phase 1.
> Names, signatures and commands will change after the spikes. Package names use the provisional
> `@adaptive/*` scope.

An integration has three steps: install the SDK, register a small contract, and insert a slot or a
hook. You can adopt UI only, hooks only, or both. You do not need to inventory your whole schema
first.

## 1. Install and start a local runtime

```sh
pnpm add @adaptive/server @adaptive/react
pnpm dlx @adaptive/cli init     # scaffolds adaptive.ts and a sample slot; never edits business logic
pnpm adaptive dev               # starts/connects a local runtime, loads sample features, no cloud account
```

The runtime is a separate Rust sidecar that runs next to your backend on a private network
([ADR-0003](adr/0003-local-data-plane-runtime-sidecar.md)). You do not install Rust in your app.
Only your backend talks to it. Browsers never do.

## 2. Register a contract (server only)

```ts
// adaptive.ts — server-only
import { createAdaptiveServer } from '@adaptive/server';
import { z } from 'zod';

const JobIdSchema = z.object({ jobId: z.string() });

export const adaptive = createAdaptiveServer({
  appId: process.env.ADAPTIVE_APP_ID!,
  environment: 'production',
  runtimeUrl: process.env.ADAPTIVE_RUNTIME_URL!,
  // Tenant and actor come from your verified server session, never from browser input.
  resolveContext: async (request) => getVerifiedHostContext(request),
});

adaptive.resource('jobs.get', {
  version: '1.0.0',
  input: JobIdSchema,
  output: JobViewSchema,
  authorize: ({ actor, input }) => canReadJob(actor, input.jobId),
  resolve: ({ tenantId, input }) => getTenantJob(tenantId, input.jobId),
});

adaptive.hook('job.beforeComplete', {
  version: '1.0.0',
  input: CompletionContextSchema,
  output: GuardResultSchema,
  mode: 'guard',
  failurePolicy: 'deny',
  deadlineMs: 100,
});
```

Zod schemas are converted to JSON Schema. Unsupported constructs (refinements, transforms,
non-JSON types) produce explicit warnings. Raw JSON Schema is accepted too. Contracts never
include implementation details or secrets.

## 3. Insert a slot (UI)

```tsx
// existing job details page — features render with your components and tokens
<AdaptiveProvider client={adaptiveBrowserClient} components={hostComponents}>
  <ExistingJobDetails job={job} />
  <FeatureSlot name="job.details.sidebar" context={{ jobId: job.id }} />
</AdaptiveProvider>
```

`adaptiveBrowserClient` talks only to a same-origin route on your backend and uses your existing
session. How that route is mounted and how the client is created are not designed yet. Slot
`context` is a hint, not a credential: your server resolves the real tenant, actor and job. With
no feature installed, the slot renders nothing. An invalid feature UI is caught by an error
boundary that shows a diagnostic id, and the rest of your page keeps working. Features describe UI
as data and cannot run scripts in the page ([ADR-0007](adr/0007-declarative-ui-protocol.md)).

## 4. Guard the authoritative operation

Put the guard **inside the service that actually commits the change**, so API, mobile and batch
callers all go through it. Disabling a button is not enough.

```ts
// existing authoritative complete-job service (pseudo-code)
return db.transaction(async (tx) => {
  const job = await loadAndLockJob(tx, actor.tenantId, jobId);
  await assertCanComplete(actor, job); // your rules run first
  const evidence = await readVerifiedEvidenceForJob(job, actor); // host-verified records
  const decision = await adaptive.evaluateGuard(
    'job.beforeComplete',
    { job: toCompletionView(job), evidence, actor: toActorView(actor) },
    { context: trustedContext(actor), deadlineMs: 100 },
  );
  if (!decision.allowed) throw new BusinessRuleError(decision.reasons);
  return markComplete(tx, job);
});
```

Guards are pure: they get the snapshot you built and return allow or deny
([ADR-0006](adr/0006-pure-synchronous-guard-hooks.md)). They cannot widen what your own checks
allow. You keep handling locking, races and revalidation.

| Situation                                                   | Result of `evaluateGuard`                                 |
| ----------------------------------------------------------- | --------------------------------------------------------- |
| No feature installed for this tenant (state known)          | allowed. Your existing logic decides.                     |
| All installed guards allow                                  | allowed                                                   |
| Any guard denies                                            | denied, with bounded reasons (deny wins)                  |
| Guard trap, timeout or invalid output; runtime unreachable  | `unavailable`. With `failurePolicy: 'deny'`, not allowed. |
| Install state unknown or signed lease expired (default 24h) | `unavailable` for required guards (fail closed)           |

## 5. Check contracts in CI

```sh
pnpm adaptive contracts export                                # canonical JSON + digest
pnpm adaptive contracts check --candidate ./contracts.json   # compare with the published environment contract
```

`check` exits nonzero when a change is incompatible with, or unknown for, an installed required
feature. A digest change only tells you that something changed. Whether it is compatible is
decided by schema checks and fixture tests ([threat model](threat-model.md),
[ADR-0008](adr/0008-versioning-revocation-offline-policy.md)).

## Where code and data go

- **Your backend and the runtime sidecar** (your network): tenant data, guard inputs and feature
  records. These are never sent to our control plane at request time.
- **Our control plane:** contract schemas, feature source, signed artifacts and installation state.
  The runtime pulls from it in the background and keeps working offline for the lease period.
- **The browser:** your page plus validated UI trees. It holds no runtime or admin credentials.
