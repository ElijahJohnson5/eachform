# @eachform/server

Host **backend** SDK: register a contract, evaluate guards on the authoritative mutation path, and
serve the same-origin slot and submit routes for `@eachform/react`. Server-only, Node ≥ 26,
framework-neutral (Web Fetch `Request`/`Response`). Status: Phase 1, plus the Phase 2 feature
storage, host actions, record data sources and submit route on the canonical Phase 2 protocol
(`protocol/README.md`), plus the Phase 3 runtime states and the opt-in outage bypass through the
signed installation index. Every protocol document the SDK sends or receives (`contract-bundle`,
`guard-envelope`, `evaluation-outcome`, `slot-request`, `slot-resolution`, `slot-response`,
`feature-storage`, `submit-request`, `submit-response`, `submit-problem`, `action-audit-event`,
`submit-audit-event`,
`runtime-health`) is typed and validated by `@eachform/protocol` (limits → parse → schema →
semantic); the document types the host sees (`SlotResponse`, `SlotPanel`, `UiTree`, `UiNode`,
`SubmitRequest`, `SubmitResponse`, `SubmitProblem`, `ActionAuditEvent`, `CollectionDefinition`,
`FeatureStorage`, `RuntimeHealth`) are re-exported from there.

`runtime.secret` is lowercase hex of at least 32 bytes, the same format as a secret in the
runtime's `EACHFORM_RUNTIME_KEYS=id:hexsecret`, or raw bytes. The link is authenticated both ways
by the protocol's reference implementation (`@eachform/protocol/signing`, specified under
"Runtime private API" in `protocol/README.md`), with symmetric primitives only:

- Requests are signed with HMAC-SHA256 over `METHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256_HEX\n`.
- The runtime MACs its answer (`x-eachform-response-signature`) under a key derived from the same
  secret with HKDF-SHA256, binding the status, the exact response bytes and this request's key
  id, nonce, timestamp, path and body hash. The SDK checks it in constant time before it parses
  anything. A `200` without a valid MAC is `unavailable` / `unauthenticated_response` (logged at
  `error`): whatever answered on the runtime's address was not the runtime. It never becomes
  `allowed` or a panel.

`runtime.url` must be a loopback origin (`127.0.0.0/8`, `[::1]`, `localhost`) or `https:`.
Plain `http:` to any other host (e.g. `http://runtime:7171` on a compose network) is refused at
construction unless you set `runtime.allowInsecureRemote: true`: requests and responses stay
authenticated, but guard inputs and tenant and actor ids travel unencrypted. Make sure no global
HTTP proxy (`NODE_USE_ENV_PROXY`, a global undici dispatcher) sits between the host and the
runtime.

`runtimeHealth()` probes the unauthenticated `GET /v1/health`. Its answer is not MACed, so use it
for readiness and dashboards only, never to decide whether an operation may proceed. It reports
the Phase 3 `mode`, `state`, `generation` and `notAfter` (see
[Runtime outages](#runtime-outages-and-the-signed-installation-index)).

During a runtime outage every guarded operation fails closed, unless you opt in to the signed
installation index (`installationIndex`), which lets tenants that provably have no guard on the
hook proceed: [Runtime outages and the signed installation index](#runtime-outages-and-the-signed-installation-index).

```ts
// eachform.ts — server-only
import { authorized, createEachformServer, runtimeFromEnv } from '@eachform/server';
import { z } from 'zod';

export const eachform = createEachformServer({
  appId: 'fieldservice',
  environment: 'development',
  // EACHFORM_RUNTIME_URL, EACHFORM_RUNTIME_KEY_ID, EACHFORM_RUNTIME_SECRET; undefined if none is
  // set (a build, a contract export). Nothing is logged at import; without a runtime the SDK
  // warns once, at the first guard or slot request, and those fail closed.
  runtime: runtimeFromEnv(),
  // Tenant and actor from YOUR verified session, plus (optionally) your own user object as
  // `host` for your resolvers. Return null when there is no session.
  resolveContext: async (request) => {
    const user = await getSessionUser(request);
    return user && { tenantId: user.orgId, actor: { id: user.id, roles: [user.role] }, host: user };
  },
  // The app's public origin(s), exactly as browsers send `Origin`.
  slotRoute: { allowedOrigins: [process.env.APP_ORIGIN!] },
  permissions: {
    'jobs.read': { description: 'Read jobs' },
    'inspections.write': { description: 'Record inspections' },
  },
  // Feature storage (ADR-0011): feature records and the stored results of actions.
  storage: postgresStore({ pool, schema: 'eachform' }), // any `StorageAdapter`
  // One event per action call, into your own audit log. Required for actions.
  onAudit: (event) => auditLog.insert(event),
});

eachform.resource('jobs.get', {
  version: '1.0.0',
  description: 'One job by id.',
  input: z.object({ jobId: z.string() }),
  output: JobViewSchema,
  permissions: ['jobs.read'],
  // Your access rule with your own user object; one read, handed on to resolve.
  authorize: async ({ host, input }) => {
    const job = await getJobForUser(host, input.jobId);
    return job ? authorized(job) : false; // exactly `true` or `authorized(value)` allows
  },
  resolve: ({ authorized: job }) => toJobView(job),
});

export const beforeComplete = eachform.hook('job.beforeComplete', {
  version: '1.0.0',
  description: 'Runs inside completeJob before commit.',
  input: CompletionInputSchema, // business data only; the actor travels in the trusted context
  mode: 'guard',
  failurePolicy: 'deny',
  deadlineMs: 100,
});

eachform.action('jobs.recordInspection', {
  version: '1.0.0',
  description: 'Records a verified inspection completion for a job.',
  input: z.object({ jobId: z.string(), complete: z.boolean() }),
  output: z.object({ recorded: z.boolean() }),
  permissions: ['inspections.write'],
  authorize: async ({ host, input }) => {
    const job = await getJobForUser(host, input.jobId);
    return job && canInspect(host, job) ? authorized(job) : false;
  },
  // Runs at most once per tenant and idempotency key; scope every write to `tenantId`.
  run: ({ authorized: job, input, idempotencyKey }) =>
    recordInspection(job, input.complete, idempotencyKey),
});

// Register resources and actions first: a slot lists the ones its panels may use.
eachform.slot('job.details.sidebar', {
  version: '1.0.0',
  description: 'Sidebar of the job details page.',
  context: z.object({ jobId: z.string() }),
  permissions: ['jobs.read', 'inspections.write'],
  resources: ['jobs.get'], // host-side allowlists; default none
  actions: ['jobs.recordInspection'],
});
```

```ts
// inside the authoritative completeJob service, after your own checks, before commit
await beforeComplete.assertAllowed(snapshot, { context: { tenantId, actor: { id, roles } } });
// or: const decision = await eachform.evaluateGuard('job.beforeComplete', snapshot, { context });
//     if (!decision.allowed) …
```

```ts
// mapping a blocked operation to your API (REST handler, server action, CLI)
if (error instanceof GuardBlockedError) return error.toResponse(); // 422 or 503, problem+json
// or pick what you need: error.code, error.status, error.detail, error.blockReasons, error.traceId
```

`assertAllowed` throws `GuardDeniedError` (status `422`: the request is fine, a rule says "not
yet") or `GuardUnavailableError` (`503`: no valid decision, retry later), both `GuardBlockedError`:

| Member                 | Denied                                                             | Unavailable                                         |
| ---------------------- | ------------------------------------------------------------------ | --------------------------------------------------- |
| `code`                 | `guard_denied` or the hook's `errorCodes.denied`                   | `guard_unavailable` or `errorCodes.unavailable`     |
| `status`               | `422`                                                              | `503`                                               |
| `detail`               | the guards' messages, joined with `; `                             | a generic "could not be checked" sentence           |
| `blockReasons`         | `[{ feature, code, message }]`, defaults filled in                 | usually `[]`                                        |
| `traceId`              | the evaluation's trace id                                          | same                                                |
| `kind`                 |                                                                    | why (`timeout`, `runtime_unreachable`, …), for logs |
| `toProblemDetails(o?)` | RFC 9457 `{ type, title, status, detail, code, reasons, traceId }` | same, `reasons: []`                                 |
| `toResponse(o?)`       | the same as `application/problem+json`, `no-store`                 | same                                                |

The problem details never contain the runtime URL, the unavailable `kind` or other internals.
`hook(name, { errorCodes: { denied: 'completion_blocked', unavailable: 'completion_unavailable' } })`
keeps your API's own codes; it is host configuration and not part of the contract.

```ts
// app/api/eachform/[...eachform]/route.ts (Next.js): slots, submit, pages, page-submit and,
// with the `studio` option, the Studio relay, all under /api/eachform (`basePath`)
export const GET = eachform.handler;
export const POST = eachform.handler;
```

`eachform.handler(request)` answers `404 {"error":"not_found"}` for anything else and `405` for a
known route with another method. The four `handle…Request` methods stay for apps that route
themselves. `projectConfig()` reads `eachform.json` (app, environment, origin; `EACHFORM_APP`,
`EACHFORM_ENVIRONMENT` and `APP_ORIGIN` override it) and the runtime settings from the
environment; `resolveUser` (`{ tenantId, id, role }` or `null`) is the short form of
`resolveContext`; `describe()` is what `eachform doctor` reads.

```ts
// scripts/export-contract.ts
const { digest } = await eachform.writeContract('contracts/fieldservice.contract.json');
// CI drift check (canonical JSON, so formatting doesn't matter):
if (!(await eachform.checkContract('contracts/fieldservice.contract.json')).upToDate)
  process.exitCode = 1;
```

## Guards fail closed

`evaluateGuard` never throws and returns `allowed: true` only for a schema-valid `allowed`
`evaluation-outcome` from the runtime, with a valid response MAC for this request and the
request's traceId, before the deadline. Everything
else is `unavailable` and must block like a denial (`assertAllowed` throws `GuardDeniedError` or
`GuardUnavailableError`). The deadline covers validation and the runtime round trip and is capped
at the hook's `deadlineMs` (≤ 100 ms).

**No cold first call.** Node loads its HTTP client lazily, and a process's first connection (for
example through a container's port mapping) can take longer than a whole hook budget. So
`createEachformServer` warms itself: it starts one unsigned `GET /v1/health` at construction
(the client loads in that tick) and keeps the connection alive. It never blocks construction,
never throws, and its answer decides nothing (`eachform.runtime.connected` at `debug`, or
`eachform.runtime.unreachable_at_startup` at `warn`). A guard or slot request that arrives while
the warm-up still runs waits for it first, at most 1 s and only once per process, and only then
starts its own deadline: one-time client setup is excluded from the budget, evaluation is not.
You need no warm-up code of your own; `runtime.warmUp: false` turns it off.

Guard input is validated against the hook's input schema before anything is sent. Values that are
not protocol JSON fail closed as `invalid_input`: **lone surrogates are rejected, never replaced**
(silently rewriting data a guard decides on is worse than blocking), as are `Date`, `Map`,
bigints, non-finite numbers and class instances. Object members whose value is `undefined` are
dropped, as `JSON.stringify` does.

## Runtime outages and the signed installation index

When the runtime is down, the SDK cannot tell "this tenant has no guard on this hook" from "the
runtime is unavailable", so by default **every guarded operation fails closed during an outage**,
including for tenants that have no features at all. Phase 3 adds an opt-in way out
([ADR-0008](../../docs/adr/0008-versioning-revocation-offline-policy.md), "Runtime outage and
tenants without guards"): the control plane signs an **installation index** with every snapshot
generation (which tenants have guards on which hooks; hook names and external tenant ids only),
the runtime serves it, and the SDK keeps the newest valid one in memory.

```ts
import { createEachformServer, installationIndexFromEnv, runtimeFromEnv } from '@eachform/server';

export const eachform = createEachformServer({
  appId: 'fieldservice',
  environment: 'production',
  runtime: runtimeFromEnv(),
  // EACHFORM_TRUST_ROOT: path to the control plane's trust-root JSON (or the JSON itself)
  // EACHFORM_ENVIRONMENT_ID: this environment's id from the management UI (a UUID)
  installationIndex: installationIndexFromEnv(), // undefined (bypass off) when neither is set
});
```

**Trust root.** The `trust-root` document lists the control plane's **root** public keys
(SLH-DSA-SHA2-128s, ADR-0010); the platform operator publishes it (`eachform-keytool`,
`mise run keys:dev` locally writes `target/dev-keys/trust-root.json`). It is public, not a
secret, but it is what the SDK trusts: install it like a CA certificate, from your deployment
configuration, never from the runtime or a browser. Several roots allow rotation. Pass the
document itself (`installationIndex: { trustRoot, environmentId }`, parsed or as JSON text or
bytes) if you do not use the environment variables. `refreshIntervalMs` (default 60 000, `0` for
none) sets the periodic refresh.

**What the SDK does.** After the construction warm-up, on every newer generation the runtime
reports (guard outcomes, slot resolutions, `runtimeHealth()`) and every `refreshIntervalMs`, it
calls the signed `GET /v1/installation-index` (request signature and response MAC as for guards)
and keeps the index only if:

1. the envelope verifies under the trust root (`verifyEnvelope('eachform/installation-index', …)`:
   root, certificate, purpose, SLH-DSA signature, payload schema);
2. it names this `appId`, `environment` and `environmentId`;
3. its lease has not ended (`notAfter`) and its signing certificate is still valid;
4. its generation is not lower than the cached one (generations never go backwards).

It also tracks the **highest generation the runtime has reported** (MACed outcomes and
resolutions, the index itself, and the unauthenticated health probe, which can only raise it and
so only ever narrows the bypass).

**The bypass rule.** A guarded operation proceeds without a runtime decision **only** when all of
these hold; every other case fails closed exactly as before:

- the runtime call failed with an **outage**: no connection (`runtime_unreachable`), no complete
  answer before the deadline (`timeout`), a `5xx` (`runtime_rejected`), or a `200` without a valid
  response MAC (`unauthenticated_response`). Not outages: `cancelled`, every `4xx` (a `401` is a
  key or clock problem), an oversize response, an authenticated `503 installation_state_unknown`,
  and every `200` the runtime MACed, including `unavailable` outcomes;
- a cached index exists, is within its lease and certificate validity now;
- its generation is at least the highest generation seen from the runtime;
- the index lists no guard for this tenant on this hook (`indexHasGuard` is `false`).

The decision is then `{ allowed: true, outcome: 'allowed', source: 'installation-index',
generation, outage: { kind, detail } }` (`assertAllowed` returns it), and the SDK logs one
`eachform.guard.outage_bypass` event at `warn` with `hook`, `tenant`, `generation`, `traceId` and
the outage `kind`: forward it to your audit log. When the bypass does not apply, the `unavailable`
decision's `detail` says why (`no outage bypass: no_index`, `index_expired`,
`index_older_than_seen` or `tenant_has_guard`). A runtime that is up always decides: the index
never overrides an answer.

**Runtime states.** A managed-mode runtime whose snapshot lease ended answers every guard with
`unavailable` / `snapshot_expired`, and one without a valid snapshot (a cold start before its
first sync) with `state_unknown`. Both are denials (`GuardUnavailableError`, 503) for every tenant,
the bypass included, and are logged with an explanation. `runtimeHealth()` reports `mode`
(`local`/`managed`), `state` (`active`/`expired`/`unknown`), `generation` and `notAfter`;
`healthy` is `false` unless the state is `active`. With `installationIndex` configured it also
carries `installationIndex` (`generation`, `notAfter`, `highestSeenGeneration`, `usable`,
`lastRefresh`), also available as `installationIndexStatus()`. `refreshInstallationIndex()`
fetches now; `close()` stops the periodic refresh.

**Residual risks.**

- **Memory only.** The index is never written to disk (a stored copy would be one more thing to
  protect and replay). A host process that starts, or restarts, while the runtime is down has no
  index and fails closed for every tenant until the runtime is back.
- **Staleness within a lease.** If the SDK never observes a newer generation (the runtime went
  down right after the control plane installed a guard, before the SDK fetched the new index),
  the cached index can let a tenant through that has just been given a guard, until its
  `notAfter` (the environment's lease, 24 h by default). This is the same window ADR-0008 accepts
  for an offline runtime; the bypass never outlives the lease.
- **Availability, not authorization.** Anyone who can make the runtime unreachable can trigger
  the bypass, but only for tenants that the signed index proves would have been allowed by the
  same rules. Anyone who can answer on the health port can raise the generation floor and so
  turn the bypass off (fail closed).

## Mandatory guards across runtime instances (guard fleet)

A host that sends a guarded operation to more than one runtime instance and treats the guard as
mandatory (ADR-0021) names the instances and keeps its own enforcement state:

```ts
import { createEachformServer, guardFleetFromEnv, runtimeFromEnv } from '@eachform/server';

export const eachform = createEachformServer({
  // ...
  runtime: runtimeFromEnv(),
  // EACHFORM_GUARD_FLEET="a=http://10.0.0.5:7171,b=http://10.0.0.6:7171" (key: EACHFORM_RUNTIME_*)
  guardFleet: guardFleetFromEnv(),
});
```

- `evaluateGuard(hook, input, { context, member: 'a' })` evaluates on that member, never uses the
  installation-index bypass, and an allowed decision carries `receipt` (`member`, `token`,
  `requestSha256`): the member's MACed evaluation attestation.
- `attestGuardReadiness(member, { tenant, hook, challenge })` returns the member's verified
  readiness claims (instance, boot, generation, guard set, lease end, kill switch deny);
  `newChallenge()` makes a challenge.
- `openGuardAttestation(member, token)` verifies a stored token again (inside your transaction).
- `checkReadiness(claims, scope)` and `checkReceipt(claims, scope)` return `undefined` when the
  claims prove what your locked state requires (guard set from `guardSetDigest`, generation floor,
  freshness, lease, request digest and trace id, instance and boot), else a reason for your logs.
- Refuse with `new GuardFenceError(hook, traceId, userText, diagnostic, code)`: a
  `GuardUnavailableError` (503, kind `enforcement_fenced`) whose `detail` is your text.

The reference app's `src/server/eachform/guard-enforcement.ts` and `guard-rollout.ts` show the
complete barrier and rollout. The fake runtime attests too (`runtime.attestation`: instance, boot,
guards, lease, kill switch deny, `restart()`).

## Same-origin slot route: what the SDK does and what the host must do

The handler accepts only `POST` with `content-type: application/json`, a body ≤ 16 KiB
(configurable), and the header `x-eachform-request: 1`. A cross-origin page cannot send that
header without a CORS preflight, which the route never answers. It also rejects requests whose
`Sec-Fetch-Site` is anything but `same-origin`, or whose `Origin` is not one of
`slotRoute.allowedOrigins`. Tenant and actor always come from `resolveContext`; the body
only names the slot and a context hint validated against the slot schema. `resolveContext` runs before
the slot name is looked up, so an anonymous caller gets the same `401` for registered and unknown
slots. Browsers receive
`{ panels }` or `{ error, diagnosticId? }`, never runtime URLs, credentials or raw errors.

The request body `{ slot, slotContext }` is **not a protocol document**: its schema and limits
(16 KiB by default, nesting depth 16; exactly those two members; `slot` uses the protocol's
primitive-name pattern; `slotContext` an object) are this SDK's choice and live in
`src/browser-slot-request.ts`. It is still read with the protocol's limit check and strict I-JSON
parser (no duplicate member names, no lone surrogates, no BOM).

The runtime's `slot-resolution` is validated by `@eachform/protocol` (schema, unique panels, tree
limits, data keys equal to each tree's declared keys with the same resources), and so is the
`slot-response` the route returns. For each panel, every data call must name a resource the slot
allows (see below); its
input is validated, `authorize` must return exactly `true`, then `resolve` runs and its output
must be a JSON object that matches the output schema. If any call of a panel fails, the whole
panel is dropped and logged under its `diagnosticId`: the browser never gets partial data. A
runtime failure or invalid resolution is a `503 { error: 'unavailable', diagnosticId }`.

**Bounded fan-out.** One slot request runs at most `slotRoute.maxConcurrentResourceCalls` host
resource calls at once (default 8, up to 64; the rest wait in order) and at most
`slotRoute.maxResourceCallsPerRequest` in total (default 32, up to 128; the protocol allows 16
panels x 8 data keys). Panels are admitted whole, in resolution order: a panel whose calls no
longer fit the budget is dropped (`resource_budget_exceeded`), a later smaller one may still fit.
Each call's `resourceTimeoutMs` (default 2 s) starts when it gets a slot, so the worst case for one
request is about `ceil(total / concurrent) x resourceTimeoutMs` (8 s by default). Once one call of
a panel fails, its queued calls are skipped. A resolver that ignores its `signal` keeps running
after its deadline, outside the cap: honour the signal.

**Your own user object in resolvers.** `resolveContext` may return your session's user (or any
object) as `host` next to `tenantId` and `actor`; `createEachformServer` infers its type (or
write `createEachformServer<User>(…)`), and every `authorize` and `resolve` receives it as `host`.
The SDK copies `tenantId` and `actor` out of what you return; those are the only parts that go
to the runtime. `host` is never sent, logged or exported, and `context` in resolvers holds only
the trusted part.

**Authorization, with one read.** `authorize` is mandatory and runs before `resolve`. It allows a
call only by returning exactly `true` or `authorized(value)`; `false`, `null`, a thrown error, the
record itself, a look-alike `{ value }` object or any other truthy value drops the panel before
`resolve` runs. `authorized(value)` hands what `authorize` loaded to `resolve` as `authorized`,
so a resource that has to load its record to decide access reads it once. Why this design and
not "`resolve` may return `null`" alone:

- The access decision stays one explicit, required step. With a nullable `resolve`, the easy
  way to save the second read is `authorize: () => true` plus a `resolve` that also filters,
  which makes authorization optional in practice and puts it where a refactor can lose it.
- The value only reaches `resolve` through a grant, so the natural code ("load with the
  user's access rule, then decide") is also the shortest. A grant is a branded object that only
  `authorized()` creates; returning the record by mistake (truthy) still means "not allowed".
- `resolve` returning `null` or `undefined` also drops the panel (`not_found`), for a record
  that disappeared between the two steps.

**Slot resource allowlist.** The runtime decides which installed features render in a slot and
enforces their grants, but the host never runs a resource just because the runtime asked:
`slot(name, { resources: [...] })` lists the registered resources that panels in that slot may
read. A panel whose data names anything else is dropped (`resource_not_allowed_in_slot`) before
any host code runs, so neither an impersonated runtime nor a compromised one (a sandbox escape)
can widen what a slot exposes. Rules, checked at registration:

- The default is no resources: only panels without data render.
- Each listed resource must already be registered (register resources before slots).
- Each listed resource keeps its own `permissions`; they need not be among the slot's. The
  contract states them on the resource, an installation is granted them separately, and the
  runtime withholds a panel that reads a resource whose permissions its installation was not
  granted. The slot's own `permissions` are what any panel in it needs, whatever it reads, and may
  be empty. A page surface's `resources` and `actions` follow the same rules.
- The allowlist is host configuration, not part of the contract or its digest.

`slot(name, { actions: [...] })` is the same allowlist for actions (a form's `thenAction`, a
`button`), with the same rules (registered first, each with its own permissions, default none,
not in the contract). A panel whose tree names any other action is dropped
(`action_not_allowed_in_slot`) and the submit route refuses it.

What it cannot do: the SDK still has no view of installations, so within the allowed resources it
trusts the (authenticated) runtime about which feature asked. Per-actor `authorize` always runs.

The host must additionally:

- Authenticate in `resolveContext` from its own session (cookie, token) and return `null` without
  one. Never read tenant or actor from the body, query string or headers the browser controls.
- Use `SameSite=Lax` or `Strict` session cookies and never enable CORS on this route.
- Configure the app's public origin: `slotRoute: { allowedOrigins: [process.env.APP_ORIGIN] }`
  (e.g. `https://app.example.com`, or `http://localhost:3000` in development; scheme, host and
  port exactly as the browser sends `Origin`, validated at construction). Without it, the route
  refuses every request that carries an `Origin` (403, logged at `error`; construction logs
  `eachform.slot.origins_not_configured`). The SDK never derives the expected origin from
  `request.url` by default: frameworks build that from the `Host` header, which a DNS-rebinding
  page controls. `slotRoute.trustHostHeader: true` restores that behaviour for setups whose
  session is cookie-bound to the real origin (local development); it cannot be combined with
  `allowedOrigins`. A rejected origin is a bare `403` for the browser (panels simply don't
  render), so the SDK explains it to you instead: one `eachform.slot.origin_rejected` warning per
  distinct origin (at most 32 per process) with `receivedOrigin`, `expectedOrigins` and a hint.
  The usual cause in development is opening the app at `http://127.0.0.1:3000` while
  `APP_ORIGIN` is `http://localhost:3000`: those are different origins.
- Enforce authorization in each resource's `authorize` (exactly `true` or `authorized(value)` allows) and scope
  `resolve` to `tenantId`.
- Rate-limit the route like any other authenticated endpoint, and keep runtime credentials in
  server-only configuration.

## Host actions

An action is a typed operation a user triggers from a feature panel (a form's `thenAction` or a
`button`, in slots that allowlist it) and that the host implements, authorizes and audits (spec
§4.2, §4.5). Features never call actions directly; guards never can. Each call, from the submit
route or from host code with `handle.invoke(input, { context, host, idempotencyKey })` (the key
is the protocol's `idempotencyKey`, 32 lower-case hex characters, from host code too), runs:

1. input copied as protocol JSON and validated against `input`;
2. `authorize` with the trusted context and your `host` object: exactly `true` or
   `authorized(value)` allows (as for resources); anything else, a throw or a timeout refuses;
3. an **idempotency claim** for (app, environment, tenant, action, key), compare-and-set on the
   storage adapter under the storage layer's reserved system keys
   (`eachform/v1/<app>/<env>/<tenant>/_sys/actions/<action>/<key>`, never colliding with feature
   records): a key whose result is stored replays it without running `run` again; a key
   used with other input or by another actor is `idempotency_conflict`; a key whose call still
   runs is `action_in_progress`; a key whose outcome is unknown (below) is
   `action_outcome_unknown`. Entries are kept 24 h, then cleaned up (below);
4. `run` with `authorized`, `idempotencyKey` and a `signal`, within `timeoutMs` (default 10 s);
5. the output validated against `output` and stored for the key;
6. one **audit event** to `onAudit`.

`run` throwing releases the key, so a retry runs again. Once `run` returned, or may still return,
its effect may have happened, and **the key never runs again while it is retained** (WP-P2R
finding 3): when `run` times out, returns output that is not JSON, fails its schema or is larger
than 64 KiB of canonical JSON (`MAX_STORED_OUTPUT_BYTES`: it cannot be replayed), or the result
cannot be stored (retried 3 times), the key is **outcome unknown**. Retries get
`action_in_progress` while the call's lease (`timeoutMs` + 60 s) runs, then
`409 action_outcome_unknown` (audited) for 24 h; the key is recorded as unknown at once when
storage allows it, and a lease that runs out (a crashed process, a storage outage) turns unknown by
itself, so nothing ever falls back to "absent". Logged as `eachform.action.outcome_unknown`,
`eachform.action.result_not_stored` or `eachform.action.output_too_large`; alert on them. For
effects that must happen once, also pass `idempotencyKey` to your own write (a unique column) and
check it before a new attempt. Without `storage` or `onAudit`, every action call fails closed
(`action_unavailable`), and registration warns once.

**Retention and quota** (WP-P2R finding 4). Entries are deleted 24 h after they complete (a pending
one 24 h after its lease): an expired key is taken over when it returns, calls with new keys sweep
one page (64 entries) of their tenant's expired entries at most once a minute per process, and
`await eachform.sweepActionResults({ tenantId, maxPages? })` sweeps a tenant from the start for a
periodic job (tenants that went quiet). Each tenant's live entries are counted (one counter key,
`…/<tenant>/_sys/action-count/n`, changed in the same atomic commit) against
`maxActionResultsPerTenant` (default 100 000): a new key beyond it is
`429 action_quota_exceeded` once a sweep could not make room.

**Audit events** are protocol `action-audit-event` documents (`ActionAuditEvent` from
`@eachform/protocol`): `appId`, `environment`, `tenantId`, `actorId`, `action`, `actionVersion`,
`trigger` (feature, slot, panel, `form` or `button` and its id; absent from host code),
`inputDigest` (`sha256:` of the canonical input), `idempotencyKey`, `outcome` (`succeeded`,
`replayed`, `denied`, `invalid_input` or `failed`), `code` (the problem code of a refusal or
failure: whether a `failed` call timed out, so its effect is unknown, hit an idempotency conflict
or lost its storage), `traceId`, `at`, `durationMs` and, for server-side failures,
`diagnosticId`. **Never the input itself.** Every call of a registered action with JSON input is
audited, refused ones too; an unknown action name or input that is not JSON is a host
programming error, refused and logged but not audited (there is no action version or input
digest to record). A throwing `onAudit` is logged (`eachform.action.audit_failed`) and does not
undo a call whose effect is committed.

**Record writes and refused submits** (WP-P2R finding 8) go to `onSubmitAudit` as protocol
`submit-audit-event` documents (`SubmitAuditEvent`): `tenantId`, `actorId`, `slot`, and once
found `feature`, `panelId`, `trigger` (`form` or `button` and its id) and `record` (`collection`,
`id`, the `version` written), the `idempotencyKey`, `outcome` (`written`, `replayed` for a
transport retry of the same attempt, or `refused` with the problem `code`: the panel does not
render for the user, `records.authorize` refused the write, invalid values, a version conflict, a
full collection, ...), `traceId` and `at`; never values. Refusals before the session is known
(CSRF, origin, no session) and for unregistered slots are not audited (no actor or slot to name).
It is a separate sink so that an `onAudit` written for action events keeps receiving only those.
Without it, record writes are only logged (`eachform.submit.record_written`, and refusals as
`eachform.submit.request_failed`, both with `tenantId` and `actorId`); a throwing sink is logged
(`eachform.submit.audit_failed`) and does not change the answer.

**Errors** are `ActionError` (`code`, `status`, `traceId`, `diagnosticId?`, `toProblemDetails()`,
`toResponse()` as `application/problem+json`):

| Code                     | Status | When                                                         |
| ------------------------ | ------ | ------------------------------------------------------------ |
| `unknown_action`         | 404    | not registered                                               |
| `invalid_action_input`   | 422    | not JSON, fails the input schema, malformed key              |
| `action_denied`          | 403    | `authorize` refused                                          |
| `idempotency_conflict`   | 409    | key used with other input or by another actor                |
| `action_in_progress`     | 409    | a call with this key is running (or timed out, lease active) |
| `action_outcome_unknown` | 409    | a call with this key may have taken effect; never run again  |
| `action_quota_exceeded`  | 429    | the tenant holds `maxActionResultsPerTenant` live results    |
| `action_failed`          | 500    | `authorize` or `run` threw, or invalid output                |
| `action_timeout`         | 504    | `run` missed its deadline; the effect is unknown             |
| `action_unavailable`     | 503    | no `storage`/`onAudit`, or storage failed                    |

## Feature records in panels

With `storage` configured, panels can bind feature records. The runtime's `slot-resolution`
carries each record source as `{ record: { collection, id } }` with the id already substituted
from the slot context (a slot value that is not a record id withholds the panel), the
declarations of the collections the panel uses, its forms and the actions it may trigger
(`protocol/README.md`, "Slot resolutions"). The SDK validates the resolution as a protocol
document, then reads each record through the feature store (above): the key is built only from
trusted values, app, environment, **the tenant from `resolveContext`**, **the panel's feature
from the authenticated resolution**, the collection and the substituted id. The browser gets the
whole record as the protocol's `feature-record` (`{ id, version, createdAt, updatedAt,
updatedBy, body }`) or `null` when there is none, so fields bind `data.<key>.body.<field>` and a
form's `expectedVersion` is the bound record's `version`. Record reads share the resource calls'
per-call deadline, concurrency limit and per-request budget (`maxResourceCallsPerRequest`); a
tree has at most 4 record sources.

**Records are host-authorized, per actor and per record (ADR-0012).** The runtime only knows
which collections an installation is granted (`collections` in `eachform.local.json`; absent
grants none). Whether _this user_ may see or change the record a slot value names is the host's
decision, so a slot that shows panels with records must say how:

```ts
eachform.slot('job.details.sidebar', {
  version: '1.0.0',
  description: 'Sidebar of the job details page.',
  context: JobRef,
  permissions: ['jobs.read', 'inspections.write'],
  resources: ['jobs.get'],
  actions: ['jobs.recordInspection'],
  records: {
    // Every record read (each render) and write (each form submit). Exactly `true` allows.
    authorize: async ({ context, host, feature, collection, id, access }) =>
      access === 'read' ? canViewJob(host, id) : canEditJob(host, id),
    // Optional host allowlist: which feature collections this slot may show at all.
    collections: { 'installation-compliance': ['inspections'] },
  },
});
```

- `authorize` receives the trusted `context` (and `tenantId`, `actor`), your `host` object, the
  `feature` and `collection` from the authenticated resolution, the record `id` the runtime
  substituted from the slot context (a browser-chosen hint: check that it names something this
  actor may see), `access` (`read` or `write`), `slot`, `traceId` and an `AbortSignal`. It has
  the resources' per-call deadline (`resourceTimeoutMs`). Only exactly `true` (or a promise of
  it) allows; anything else, a throw or the deadline drops the panel (read) or refuses the
  submit (write: `403 forbidden` on refusal, `503 unavailable` when the hook throws or times
  out), with nothing read, written or run.
- Without `records`, every panel that reads or saves a record is dropped from the slot
  (`records_not_allowed_in_slot`) and the submit route answers 404: record access is denied by
  default.
- `collections` maps feature ids to collection names. When set, a panel using any other
  (feature, collection) is dropped whatever the runtime says (`collection_not_allowed_in_slot`),
  so a forged or compromised runtime answer cannot point the slot at another feature's records.
  Without it, `authorize` sees every (feature, collection) the runtime resolves and must check
  `feature` itself.
- `records` is host configuration, not part of the contract.

Before anything runs, every panel is checked against host configuration, and fails whole:

- every action the panel may trigger (its `actions`) is in the slot's action allowlist and
  registered here with the version the runtime resolved;
- every resource is in the slot's resource allowlist and registered;
- a panel that reads or saves records is in a slot with `records`, uses only collections its
  resolution carries (the runtime's grants) and, when the slot lists them, the slot's allowed
  collections; storage is configured.

Stored records are not validated again when they are read: the store validated each body when it
wrote it, and a record written under a newer additive collection version must stay readable when
the feature rolls back. A stored value that is not a record this SDK wrote (`corrupt_record`), a
storage error or a timeout drops the panel (`record_read_failed`, `record_timeout`); an
incompatible or invalid collection drops it too (`invalid_collection`); without `storage`, panels
with records are dropped (`storage_not_configured`).

## Submit route: forms and buttons

`handleSubmitRequest` serves `POST /api/eachform/submit` with exactly the slot route's protections
(the code is shared: CSRF header, `Sec-Fetch-Site`, `allowedOrigins`, JSON, 16 KiB, strict parse,
identity from `resolveContext` before any lookup). The body is a protocol `submit-request`: it
names things and never describes them.

```json
{
  "slot": "job.details.sidebar",
  "slotContext": { "jobId": "job_1" },
  "feature": "installation-compliance",
  "panelId": "inspection-panel",
  "formId": "inspection",
  "values": { "photos": true, "wiring": true },
  "expectedVersion": 3,
  "idempotencyKey": "<32 lowercase hex, one per submit attempt>"
}
```

A button sends `buttonId` instead of `formId`, `values` and `expectedVersion`. Any other member,
such as a tree, collection, action, record id or tenant, is a 400. Then:

1. The slot is **re-resolved through the runtime** (`resolve-slot`, signed, response MAC
   checked, validated): the authoritative tree for this tenant now. The panel is looked up by
   (feature, panelId) and passes the same host checks as on the slot route; the form or button by
   id (404 otherwise).
2. The panel must **render for this user now**, exactly as on the slot route, before anything
   else the user sent is looked at: every resource's per-actor `authorize` passes and, for each
   record, `records.authorize` allows the `read` and the record reads (404 otherwise, the same
   404 whatever the values: a user who may not see the panel learns nothing about the form or
   its schema). So the host gates the write too: a form never writes the record of a job its
   user may not read, even though the record id comes from the slot context.
3. **Form:** values only for the form's own fields, typed like the field (checkbox boolean,
   select one of its options, number within `min`/`max`, text within `maxLength`), then the
   collection's record schema and `maxRecordBytes`, checked by the feature store exactly as a
   write would: `422 invalid_values` otherwise, with `errors: [{ field, message }]` for the
   fields it can name (plain text, never the value). `expectedVersion` is required when the form
   has `saveRecord` (`null` creates the record) and refused otherwise (400). Then
   `records.authorize` must allow the `write` (`403 forbidden` otherwise).
4. The `thenAction` (form) or button action input is mapped from literals, `slot.*`, `form.*`
   (forms) or `data.*` (buttons, from the SDK's own resolution of the panel, never the browser).
   The host's `authorize` runs **before any write**: a refusal (`403 action_denied`) writes
   nothing.
5. **Form with `saveRecord`:** the record is written through the feature store with
   compare-and-set on `expectedVersion`, at the record the runtime resolved for the form
   (`forms[formId].saveRecord`), under (app, env, trusted tenant, panel feature). A conflict is
   `409 version_conflict` with `current: { version, value } | null` and the refreshed `panel`;
   the action does not run. A full collection is `409 record_limit`, contention `503 busy`;
   anything else the store refuses is a `500`.
6. The action runs through the full action path (idempotent by `idempotencyKey`, audited with its
   trigger: feature, slot, panel, `form` or `button` and its id).
7. `200 { panel }` (`submit-response`): the panel as the slot route serves it now (`null` if it
   no longer renders).

**Ordering and failure.** Feature storage and your tables cannot commit atomically, so the record
is written first and the action second, and the action is authorized before the write. If the
action fails after the write (throws, times out, storage for its result fails), the record stays
written: feature data is non-authoritative (spec §12) and the authoritative effect lives in your
tables. The answer is the action's problem details **plus the refreshed `panel`**, which shows the
saved record and its new version, so the UI stays consistent and the user can submit again (a new
attempt: new key, new version). A transport retry of the same attempt (same key) is safe: a write
whose stored result already equals it (same attempt, same body, same actor, one version later)
counts as done, and the action replays its stored result. The record stores a digest of the
attempt's key for this (never sent to the browser), so a second attempt with a new key, from
another tab or a double click, on the same stale version is a `409 version_conflict` like
anyone else's and its action does not run again (WP-P2R finding 5).

Every non-200 answer is a protocol `submit-problem` (`application/problem+json`: `type`, `title`,
`status`, `detail`, `code`, `traceId`, `diagnosticId` for 5xx, and `panel`, `current`, `errors`
as above), never runtime URLs, validation messages or values. The React SDK shows its own text
for `version_conflict` and the field errors for `invalid_values`, and `detail` otherwise.

## Schemas: JSON Schema 2020-12 or Zod 4

**Write each shape once.** Resolvers and guard calls are typed from the schema: Zod schemas give
their output type, and `jsonSchema({ … })` infers the type of a raw schema literal (`type`,
`properties` + `required`, `items`, `enum`, `const`, `anyOf`/`oneOf`; anything else, such as
`$ref`, is `unknown` rather than a guess), so no separate TypeScript interface is needed:

```ts
const JobRef = jsonSchema({
  type: 'object',
  required: ['jobId'],
  properties: { jobId: { type: 'string', maxLength: 128 } },
});
type JobRef = InferValue<typeof JobRef>; // { jobId: string }
```

`jsonSchema<T>(schema)` with an explicit type still works and is not checked against the schema.
Validation always uses the schema itself, whatever the type says.

Raw JSON Schema is used as is, with local `#…` references. References to the **protocol's own
schemas** are allowed too: register a protocol schema directly with
`protocolSchema('job.beforeComplete@1.0.0.input')` (typed with the protocol's generated type), or
`$ref` a protocol definition by absolute URI (`https://eachform.invalid/protocol/v1/common.schema.json#/$defs/opaqueId`).
The contract must be self-contained (the runtime resolves no remote references), so the SDK
copies each referenced protocol definition unchanged into the schema's `$defs` under its own
name, points the reference at the copy and drops a protocol `$id`. The result depends only on the
schema and the bundled protocol version, and accepts and rejects exactly what the protocol
validator does (tested against the protocol fixtures). Any other remote reference, an unknown
protocol definition or a name that collides with the schema's own `$defs` is a registration
error. Zod 4 schemas are
converted without importing `zod` (it is an optional peer dependency), via the converter each
classic schema carries. Constructs JSON Schema cannot express produce warnings (logged as
`eachform.schema.warning`, listed by `schemaWarnings()` and in `exportContract().warnings`; set
`strictSchemas: true` to make them errors):

| Code                  | Construct                                      | Effect                                      |
| --------------------- | ---------------------------------------------- | ------------------------------------------- |
| `refinement`          | `refine`, `superRefine`, custom checks         | Not enforced by the SDK or the runtime      |
| `transform`           | `transform`, `preprocess`                      | Not applied; raw values are validated       |
| `non_json_type`       | `date`, `bigint`, `map`, `set`, `undefined`, … | Field becomes `{ "not": {} }` (fail closed) |
| `default_not_applied` | `default`, `prefault`, `catch`                 | Kept as an annotation, never applied        |

## Feature storage: choosing and configuring an adapter

Features that declare storage (for example a checklist's answers) keep their records in **your**
database, through the adapter you pass to `createEachformServer` ([ADR-0011](../../docs/adr/0011-feature-storage-behind-sdk-adapters.md)).
The runtime sidecar stays stateless. Feature data is non-authoritative: guards never read it, and
anything that matters to your app goes through your own host-authorized actions.

```ts
import { postgresStore } from '@eachform/server/storage/postgres';
import { postgresTlsConfig } from '@eachform/server/tls';
import { Pool } from 'pg';

const pool = new Pool({ ...postgresTlsConfig(process.env.EACHFORM_STORAGE_DATABASE_URL!), max: 5 });
const storage = postgresStore({ pool, schema: 'eachform' }); // table eachform.feature_storage
await storage.ensureSchema(); // or run postgresStorageSql({ schema: 'eachform' }) in a migration

export const eachform = createEachformServer({ ...options, storage });
```

| Adapter   | Import                              | Use it when                                        | Durability                                                                    |
| --------- | ----------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------- |
| Postgres  | `@eachform/server/storage/postgres` | You run Postgres (the default choice)              | Transactional; your backups cover it                                          |
| Redis     | `@eachform/server/storage/redis`    | Redis is your primary store and has persistence on | **Only with AOF and/or RDB persistence**; without it a restart loses all data |
| SQLite    | `@eachform/server/storage/sqlite`   | One server, development, demos                     | WAL + `synchronous = FULL`; **single node only** (one local file)             |
| In-memory | `@eachform/server/storage/memory`   | Tests                                              | None: gone when the process exits                                             |

Each adapter is its own entry point, so only the one you import loads. The adapters never import
a database client: you pass your own `pg` pool or `redis` client (optional peer dependencies,
tested with `pg` 8.23.1 and `redis` 6.3.1; install only the one you use). SQLite uses Node's
built-in `node:sqlite`.

- **Postgres:** one table, `key text COLLATE "C" PRIMARY KEY, value bytea, version bigint`, in a
  schema you name (default `eachform.feature_storage`). Writes are transactions with
  compare-and-set on `version`; batches lock rows in key order, so they cannot deadlock each
  other. All SQL is parameterised; the schema and table names are validated identifiers. TLS is
  your pool's configuration: build it with `postgresTlsConfig` (TLS 1.3 with ML-KEM key
  exchange, ADR-0010), as above.
- **Redis:** `redisStore({ client, prefix: '{eachform}' })` with a connected node-redis client.
  Three Redis keys per prefix (`<prefix>:v`, `:n`, `:k`) in one cluster hash slot; writes and
  scans are Lua scripts, which Redis runs atomically (versions compared and written as integers).
  One slot means one Redis CPU for every tenant and no cluster scale-out, so on a cluster use
  `redisStore({ client, prefix: 'eachform', shardByTenant: true })`: one shard (three keys in
  their own hash slot, `<prefix>:{<tenant tag>}:…`) per tenant. Every commit stays atomic, since
  the SDK only commits keys of one tenant together and only scans within one tenant; a commit
  across tenants or a scan that could span several is refused (WP-P2R finding 9). The two layouts
  use different Redis keys: pick one before storing data. Redis keeps data in memory: configure
  `appendonly yes` (with `appendfsync always`, or `everysec` and accept losing up to a second of
  writes) and/or RDB snapshots, and `maxmemory-policy noeviction`. Replication is asynchronous, so
  a failover can lose the latest writes. The adapter only calls node-redis's
  `sendCommand(args, { typeMapping })`; another client needs a wrapper with that shape (and must
  pass the conformance suite).
- **SQLite:** `sqliteStore({ path: '/var/lib/app/eachform.db' })` (or `{ database }` with your
  own `DatabaseSync`). One file on one machine: several processes on that host are fine, replicas
  on several hosts or a network file system are not. `node:sqlite` is synchronous, so the adapter
  never lets SQLite wait for another process's lock for more than 10 ms inside a call; it waits
  between attempts with timers instead, up to `busyTimeoutMs` (default 5000), and the event loop
  keeps serving other requests meanwhile. Back it up with `VACUUM INTO` or
  `node:sqlite`'s `backup()`, not by copying the open file.

**Isolation recommendations.** The SDK scopes every key to app, environment and tenant itself,
but keep feature data apart from your business data too:

- Postgres: a separate schema (`eachform`) and a role that may only use it:
  `CREATE ROLE eachform_storage LOGIN; GRANT USAGE ON SCHEMA eachform TO eachform_storage;`
  `GRANT SELECT, INSERT, UPDATE, DELETE ON eachform.feature_storage TO eachform_storage;` and a
  separate pool for it. Create the table with a migration role, not the app role.
- Redis: a dedicated key prefix, ideally a dedicated database or ACL user restricted to that
  prefix (`~{eachform}:*`, or `~eachform:*` with `shardByTenant`) and to `EVAL`, `EVALSHA`.
- SQLite: a file of its own, readable only by the app's user.

**What the SDK enforces above the adapter** (an adapter is a dumb versioned key-value store and
cannot widen access unless it ignores the keys it is given):

- Keys are derived only from trusted values: `appId` and `environment` from the server config,
  tenant and actor from `resolveContext`, feature and collection from the feature's declaration,
  record ids (`^[A-Za-z0-9_-]{1,64}$`) and index values after validation. Every segment is
  length-checked and percent-escaped, so no id can contain the `/` separator:
  `eachform/v1/<app>/<env>/<tenant>/<feature>/<collection>/r/<recordId>`, index entries under
  `…/<collection>/i/<field>/<value>/<recordId>`.
- Collections are protocol `feature-storage` collections (`protocol/README.md`, "Feature
  storage"), validated with `@eachform/protocol`: a closed record schema subset, at most 4
  indexes, `maxRecordBytes` (2 B to 64 KiB of RFC 8785 canonical JSON) and
  `maxRecordsPerTenant` (at most 1,000,000), both required. Records are validated against the
  record schema on every write (compiled once) and capped per tenant. Reads are not validated
  again: a record written under a newer additive version stays readable after a rollback, and
  stored envelopes that are not what the SDK wrote fail closed (`corrupt_record`). Writes are
  optimistic (`expectedVersion`); a conflict returns the current record. Index entries and the
  tenant's record count change in the same atomic commit as the record.
- Pages hold at most 50 records; queries are equality on a declared index (at most 4 per
  collection), nothing else.
- A feature touches only collections it declares **and** its installation grants
  (`collections` in the installation config, enforced by the runtime and re-checked here), and
  only after the slot's `records.authorize` allowed this actor's access to the record.
- A collection changes only as the protocol's `checkCollectionCompatibility` allows: a higher
  version may add optional properties, indexes on those new properties (no stored record has a
  value for them, so nothing needs backfilling) and raise `maxRecordBytes`; any other change, or
  a changed definition under a known version, is `incompatible_schema`. Each tenant's schema
  registry (`…/<tenant>/_sys/schema/<feature>/<collection>`) keeps every version a record of
  that tenant was **written** under, so a rollback to a known version is accepted. A read only
  checks against it; a version is recorded only by a write, after the check passed. A collection
  declaration comes from the runtime's answer, so one forged answer can at most bind the tenant
  whose user wrote under it, never every tenant (WP-P2R finding 6). Data
  persists across feature revisions and rollbacks. Records are never deleted in Phase 2.

**Custom adapters.** Implement `get`, `commit` (atomic compare-and-set batch) and `scan` (ordered
prefix scan) from the `StorageAdapter` type, then run the conformance suite, which also checks
tenant isolation through the SDK on top of your adapter:

```ts
import { describeStorageAdapter } from '@eachform/server/testing';
import { describe, it } from 'vitest';

describeStorageAdapter('my adapter', async () => ({ adapter: myAdapter(), cleanup }), {
  describe,
  it,
});
```

## Testing your integration: `@eachform/server/testing`

A fake runtime for host tests, on an ephemeral loopback port. It authenticates exactly like the
real runtime, using the protocol's reference implementation: the four signature headers once
each, a known key id, a timestamp within 30 s, the HMAC over the received bytes and an unseen
nonce, else `401` with an empty body. Every answer to a verified request carries the response
MAC, and every envelope and answer is validated as a protocol document. So a host test passes
only with requests the real runtime would accept, and the SDK accepts the fake's answers only
because they are authentic.

```ts
import { decisions, startFakeRuntime } from '@eachform/server/testing';

const runtime = await startFakeRuntime(); // random key; runtime.config = { url, keyId, secret }
const eachform = createEachformServer({ ...options, runtime: runtime.config });

runtime.decide = () => decisions.denied('3 verified photos required', { reasonCode: 'photos' });
runtime.decide = (call) =>
  call.context.tenantId === 'tenant-a' ? decisions.denied('no') : decisions.allowed();
runtime.decide = () => decisions.unavailable('trap'); // or decisions.status(503), { ...d, delayMs: 300 }
runtime.panels = (call) => [/* resolved panels for slot and submit calls */];
expect(runtime.calls[0]).toMatchObject({ hook: 'job.beforeComplete', input: snapshot });
runtime.impostor = true; // answers "allowed" without the key: the SDK must fail closed
runtime.reset(); // between tests
```

A `FakePanel` is either a canonical `slot-resolution` panel exactly as the runtime sends it, or
an installed panel, `{ feature, panelId, tree, storage?, grantedCollections?, actionVersions? }`,
that the fake resolves for each call like the runtime: `slot.*` substituted into resource inputs
and record ids (a value that is not a record id, or a collection not in `grantedCollections`, the
installation's collection grants, withholds the panel; absent grants none) and the
`collections`, `forms` and
`actions` members derived from the tree (`resolveInstalledPanel` does the same for a test's own
assertions). Every resolution is validated as a protocol `slot-resolution` before it is MACed and
sent, so a test cannot pass with a panel the real runtime could not send. The same panels answer
the submit route's re-resolution, so a host test drives a whole form submit through the fake.

**Managed mode and outages.** Test your outage behaviour against the same fake:

```ts
import {
  createTestSigningAuthority,
  startFakeRuntime,
  testInstallationIndex,
} from '@eachform/server/testing';

const signing = createTestSigningAuthority(); // fresh SLH-DSA root + online key (tests only)
const runtime = await startFakeRuntime({ generation: 5 });
runtime.installationIndex = signing.signIndex(
  testInstallationIndex({
    app: 'fieldservice',
    environment: { id: environmentId, name: 'production' },
    generation: 5,
    tenants: { 'tenant-a': ['job.beforeComplete'] }, // tenant-b: no guards
    issuedAt: '2026-12-03T00:00:00Z',
    notAfter: '2026-12-04T00:00:00Z',
  }),
);
const eachform = createEachformServer({
  ...options,
  runtime: runtime.config,
  installationIndex: { trustRoot: signing.trustRoot, environmentId, clock: () => fixedNow },
});
await eachform.refreshInstallationIndex(); // { outcome: 'stored', generation: 5 }
runtime.outage = 'unreachable'; // or 'timeout' (never answers), 'error' (502 without a MAC)
// tenant-b proceeds (source: 'installation-index'); tenant-a gets GuardUnavailableError
runtime.health = { mode: 'managed', state: 'expired' }; // guards: unavailable snapshot_expired
```

`runtime.generation` is what health, outcomes and resolutions report; `runtime.health` sets the
Phase 3 health members, and a `state` of `expired` or `unknown` makes the fake answer like the
runtime (`snapshot_expired` / `state_unknown`, no panels). `runtime.installationIndex` is what
`GET /v1/installation-index` serves (an envelope or exact bytes; `404` when unset). SLH-DSA signing
takes a few hundred milliseconds per signature, so sign each index once per test file. Inject
`installationIndex.clock` instead of depending on the wall clock.

**Timeouts without wall-clock waits.** `useManualDeadlines()` replaces the clock the SDK measures
its deadlines with (guard and runtime-call deadlines, the warm-up bound, health and
resource/action timeouts) by a manual one, so a timeout test holds on a loaded CI machine. A
deadline then expires only when the test advances the returned clock; `useRealDeadlines()`
restores the system clock. Request signing and the index's `clock` are unaffected.

```ts
import { useManualDeadlines, useRealDeadlines } from '@eachform/server/testing';

beforeEach(() => void useManualDeadlines());
afterEach(() => useRealDeadlines());

it('denies when the runtime hangs', async () => {
  const clock = useManualDeadlines();
  runtime.outage = 'timeout';
  const decision = eachform.evaluateGuard('job.beforeComplete', input, { context });
  await vi.waitUntil(() => runtime.requests.length > 0); // the call reached the fake
  clock.advance(100); // the hook's deadlineMs
  expect(await decision).toMatchObject({ allowed: false, unavailable: { kind: 'timeout' } });
});
```

`calls` holds the verified guard envelopes (hook, version, the trusted context the SDK built, the
input), `slotCalls` the slot requests, `requests` every raw request. It is a separate entry point:
nothing from it is reachable from `@eachform/server` (checked by a test).

## Logging

Pass `logger: { debug?, info?, warn, error }`; each receives an event name and flat fields
(traceId, diagnosticId, names, kinds, statuses, timings). Secrets, signatures, guard input, slot
context, resource data, record bodies, form values and action input are never logged.

## TLS: 1.3 only, post-quantum key exchange

The runtime link is plain HTTP on loopback or a private network, authenticated by MACs. If a
deployment adds TLS as defense in depth, an `https:` `runtime.url` always means TLS 1.3 with
X25519MLKEM768 ([ADR-0010](../../docs/adr/0010-cryptography-policy.md)); pass a private CA as
`runtime.tls.ca`. A runtime that offers TLS 1.2 or only classical groups is `unreachable`.

`@eachform/server/tls` gives the same policy to the host's other TLS clients:

```ts
import { postgresTlsConfig, secureTlsOptions } from '@eachform/server/tls';

// node-postgres: spread it; TLS parameters left in the URL would override `ssl`
const pool = new Pool({ ...postgresTlsConfig(process.env.DATABASE_URL!), max: 10 });
// node:tls / node:https
const agent = new https.Agent(secureTlsOptions({ ca: privateCaPem }));
```

`secureTlsOptions` sets `minVersion`/`maxVersion` `TLSv1.3`, limits groups to X25519MLKEM768
(or pure `MLKEM768`/`MLKEM1024` on request) and keeps certificate verification on.
`postgresTlsConfig` accepts `sslmode` only as `verify-full` or absent and reads `sslrootcert` as the
CA. Evidence: `docs/phase1/pq-tls.md`.
