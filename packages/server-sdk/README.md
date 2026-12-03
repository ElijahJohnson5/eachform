# @adaptive/server

Host **backend** SDK: register a contract, evaluate guards on the authoritative mutation path, and
serve the same-origin slot route for `@adaptive/react`. Server-only, Node ≥ 26, framework-neutral
(Web Fetch `Request`/`Response`). Status: Phase 1. Every protocol document the SDK sends or
receives (`contract-bundle`, `guard-envelope`, `evaluation-outcome`, `slot-request`,
`slot-resolution`, `slot-response`, `runtime-health`) is typed and validated by
`@adaptive/protocol` (limits → parse → schema → semantic); the document types the host sees
(`SlotResponse`, `SlotPanel`, `UiTree`, `UiNode`, `RuntimeHealth`) are re-exported from there.

`runtime.secret` is lowercase hex of at least 32 bytes, the same format as a secret in the
runtime's `ADAPTIVE_RUNTIME_KEYS=id:hexsecret`, or raw bytes. The link is authenticated both ways
by the protocol's reference implementation (`@adaptive/protocol/signing`, specified under
"Runtime private API" in `protocol/README.md`), with symmetric primitives only:

- Requests are signed with HMAC-SHA256 over `METHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256_HEX\n`.
- The runtime MACs its answer (`x-adaptive-response-signature`) under a key derived from the same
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
for readiness and dashboards only, never to decide whether an operation may proceed.

```ts
// adaptive.ts — server-only
import { authorized, createAdaptiveServer, runtimeFromEnv } from '@adaptive/server';
import { z } from 'zod';

export const adaptive = createAdaptiveServer({
  appId: 'app_fieldservice',
  environment: 'development',
  // ADAPTIVE_RUNTIME_URL, ADAPTIVE_RUNTIME_KEY_ID, ADAPTIVE_RUNTIME_SECRET; undefined if none is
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
  permissions: { 'jobs.read': { description: 'Read jobs' } },
});

adaptive.resource('jobs.get', {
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

export const beforeComplete = adaptive.hook('job.beforeComplete', {
  version: '1.0.0',
  description: 'Runs inside completeJob before commit.',
  input: CompletionInputSchema, // business data only; the actor travels in the trusted context
  mode: 'guard',
  failurePolicy: 'deny',
  deadlineMs: 100,
});

// Register resources first: a slot lists the ones its panels may read.
adaptive.slot('job.details.sidebar', {
  version: '1.0.0',
  description: 'Sidebar of the job details page.',
  context: z.object({ jobId: z.string() }),
  permissions: ['jobs.read'],
  resources: ['jobs.get'], // host-side allowlist; default none
});
```

```ts
// inside the authoritative completeJob service, after your own checks, before commit
await beforeComplete.assertAllowed(snapshot, { context: { tenantId, actor: { id, roles } } });
// or: const decision = await adaptive.evaluateGuard('job.beforeComplete', snapshot, { context });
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
// app/api/adaptive/slots/route.ts (Next.js)
export const POST = (request: Request) => adaptive.handleSlotRequest(request);
```

```ts
// scripts/export-contract.ts
const { digest } = await adaptive.writeContract('contracts/fieldservice.contract.json');
// CI drift check (canonical JSON, so formatting doesn't matter):
if (!(await adaptive.checkContract('contracts/fieldservice.contract.json')).upToDate)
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
`createAdaptiveServer` warms itself: it starts one unsigned `GET /v1/health` at construction
(the client loads in that tick) and keeps the connection alive. It never blocks construction,
never throws, and its answer decides nothing (`adaptive.runtime.connected` at `debug`, or
`adaptive.runtime.unreachable_at_startup` at `warn`). A guard or slot request that arrives while
the warm-up still runs waits for it first, at most 1 s and only once per process, and only then
starts its own deadline: one-time client setup is excluded from the budget, evaluation is not.
You need no warm-up code of your own; `runtime.warmUp: false` turns it off.

Guard input is validated against the hook's input schema before anything is sent. Values that are
not protocol JSON fail closed as `invalid_input`: **lone surrogates are rejected, never replaced**
(silently rewriting data a guard decides on is worse than blocking), as are `Date`, `Map`,
bigints, non-finite numbers and class instances. Object members whose value is `undefined` are
dropped, as `JSON.stringify` does.

## Same-origin slot route: what the SDK does and what the host must do

The handler accepts only `POST` with `content-type: application/json`, a body ≤ 16 KiB
(configurable), and the header `x-adaptive-request: 1`. A cross-origin page cannot send that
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

The runtime's `slot-resolution` is validated by `@adaptive/protocol` (schema, unique panels, tree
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
object) as `host` next to `tenantId` and `actor`; `createAdaptiveServer` infers its type (or
write `createAdaptiveServer<User>(…)`), and every `authorize` and `resolve` receives it as `host`.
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
- Each listed resource's `permissions` must be a subset of the slot's `permissions`. The slot's
  permissions are exported in the contract, so they state every permission that guards data the
  slot can show; an installation the runtime admits to the slot holds all of them. If one
  resource needs a scope that not every feature in the slot should need, put it in its own slot.
- The allowlist is host configuration, not part of the contract or its digest.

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
  `adaptive.slot.origins_not_configured`). The SDK never derives the expected origin from
  `request.url` by default: frameworks build that from the `Host` header, which a DNS-rebinding
  page controls. `slotRoute.trustHostHeader: true` restores that behaviour for setups whose
  session is cookie-bound to the real origin (local development); it cannot be combined with
  `allowedOrigins`. A rejected origin is a bare `403` for the browser (panels simply don't
  render), so the SDK explains it to you instead: one `adaptive.slot.origin_rejected` warning per
  distinct origin (at most 32 per process) with `receivedOrigin`, `expectedOrigins` and a hint.
  The usual cause in development is opening the app at `http://127.0.0.1:3000` while
  `APP_ORIGIN` is `http://localhost:3000`: those are different origins.
- Enforce authorization in each resource's `authorize` (exactly `true` or `authorized(value)` allows) and scope
  `resolve` to `tenantId`.
- Rate-limit the route like any other authenticated endpoint, and keep runtime credentials in
  server-only configuration.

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
`$ref` a protocol definition by absolute URI (`https://adaptive.invalid/protocol/v1/common.schema.json#/$defs/opaqueId`).
The contract must be self-contained (the runtime resolves no remote references), so the SDK
copies each referenced protocol definition unchanged into the schema's `$defs` under its own
name, points the reference at the copy and drops a protocol `$id`. The result depends only on the
schema and the bundled protocol version, and accepts and rejects exactly what the protocol
validator does (tested against the protocol fixtures). Any other remote reference, an unknown
protocol definition or a name that collides with the schema's own `$defs` is a registration
error. Zod 4 schemas are
converted without importing `zod` (it is an optional peer dependency), via the converter each
classic schema carries. Constructs JSON Schema cannot express produce warnings (logged as
`adaptive.schema.warning`, listed by `schemaWarnings()` and in `exportContract().warnings`; set
`strictSchemas: true` to make them errors):

| Code                  | Construct                                      | Effect                                      |
| --------------------- | ---------------------------------------------- | ------------------------------------------- |
| `refinement`          | `refine`, `superRefine`, custom checks         | Not enforced by the SDK or the runtime      |
| `transform`           | `transform`, `preprocess`                      | Not applied; raw values are validated       |
| `non_json_type`       | `date`, `bigint`, `map`, `set`, `undefined`, … | Field becomes `{ "not": {} }` (fail closed) |
| `default_not_applied` | `default`, `prefault`, `catch`                 | Kept as an annotation, never applied        |

## Feature storage: choosing and configuring an adapter

Features that declare storage (for example a checklist's answers) keep their records in **your**
database, through the adapter you pass to `createAdaptiveServer` ([ADR-0011](../../docs/adr/0011-feature-storage-behind-sdk-adapters.md)).
The runtime sidecar stays stateless. Feature data is non-authoritative: guards never read it, and
anything that matters to your app goes through your own host-authorized actions.

```ts
import { postgresStore } from '@adaptive/server/storage/postgres';
import { postgresTlsConfig } from '@adaptive/server/tls';
import { Pool } from 'pg';

const pool = new Pool({ ...postgresTlsConfig(process.env.ADAPTIVE_STORAGE_DATABASE_URL!), max: 5 });
const storage = postgresStore({ pool, schema: 'adaptive' }); // table adaptive.feature_storage
await storage.ensureSchema(); // or run postgresStorageSql({ schema: 'adaptive' }) in a migration

export const adaptive = createAdaptiveServer({ ...options, storage });
```

| Adapter   | Import                              | Use it when                                        | Durability                                                                    |
| --------- | ----------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------- |
| Postgres  | `@adaptive/server/storage/postgres` | You run Postgres (the default choice)              | Transactional; your backups cover it                                          |
| Redis     | `@adaptive/server/storage/redis`    | Redis is your primary store and has persistence on | **Only with AOF and/or RDB persistence**; without it a restart loses all data |
| SQLite    | `@adaptive/server/storage/sqlite`   | One server, development, demos                     | WAL + `synchronous = FULL`; **single node only** (one local file)             |
| In-memory | `@adaptive/server/storage/memory`   | Tests                                              | None: gone when the process exits                                             |

Each adapter is its own entry point, so only the one you import loads. The adapters never import
a database client: you pass your own `pg` pool or `redis` client (optional peer dependencies,
tested with `pg` 8.23.1 and `redis` 6.3.1; install only the one you use). SQLite uses Node's
built-in `node:sqlite`.

- **Postgres:** one table, `key text COLLATE "C" PRIMARY KEY, value bytea, version bigint`, in a
  schema you name (default `adaptive.feature_storage`). Writes are transactions with
  compare-and-set on `version`; batches lock rows in key order, so they cannot deadlock each
  other. All SQL is parameterised; the schema and table names are validated identifiers. TLS is
  your pool's configuration: build it with `postgresTlsConfig` (TLS 1.3 with ML-KEM key
  exchange, ADR-0010), as above.
- **Redis:** `redisStore({ client, prefix: '{adaptive}' })` with a connected node-redis client.
  Three Redis keys per prefix (`<prefix>:v`, `:n`, `:k`) in one cluster hash slot; writes and
  scans are Lua scripts, which Redis runs atomically. Redis keeps data in memory: configure
  `appendonly yes` (with `appendfsync always`, or `everysec` and accept losing up to a second of
  writes) and/or RDB snapshots, and `maxmemory-policy noeviction`. Replication is asynchronous, so
  a failover can lose the latest writes. The adapter only calls node-redis's
  `sendCommand(args, { typeMapping })`; another client needs a wrapper with that shape (and must
  pass the conformance suite).
- **SQLite:** `sqliteStore({ path: '/var/lib/app/adaptive.db' })` (or `{ database }` with your
  own `DatabaseSync`). One file on one machine: several processes on that host are fine, replicas
  on several hosts or a network file system are not. Back it up with `VACUUM INTO` or
  `node:sqlite`'s `backup()`, not by copying the open file.

**Isolation recommendations.** The SDK scopes every key to app, environment and tenant itself,
but keep feature data apart from your business data too:

- Postgres: a separate schema (`adaptive`) and a role that may only use it:
  `CREATE ROLE adaptive_storage LOGIN; GRANT USAGE ON SCHEMA adaptive TO adaptive_storage;`
  `GRANT SELECT, INSERT, UPDATE, DELETE ON adaptive.feature_storage TO adaptive_storage;` and a
  separate pool for it. Create the table with a migration role, not the app role.
- Redis: a dedicated key prefix, ideally a dedicated database or ACL user restricted to that
  prefix (`~{adaptive}:*`) and to `EVAL`, `EVALSHA`.
- SQLite: a file of its own, readable only by the app's user.

**What the SDK enforces above the adapter** (an adapter is a dumb versioned key-value store and
cannot widen access unless it ignores the keys it is given):

- Keys are derived only from trusted values: `appId` and `environment` from the server config,
  tenant and actor from `resolveContext`, feature and collection from the feature's declaration,
  record ids (`^[A-Za-z0-9_-]{1,64}$`) and index values after validation. Every segment is
  length-checked and percent-escaped, so no id can contain the `/` separator:
  `adaptive/v1/<app>/<env>/<tenant>/<feature>/<collection>/r/<recordId>`, index entries under
  `…/<collection>/i/<field>/<value>/<recordId>`.
- Records are validated against the collection's JSON Schema (compiled once), bounded by
  `maxRecordBytes` (8 KiB by default, at most 64 KiB) and capped per tenant
  (`maxRecordsPerTenant`). Writes are optimistic (`expectedVersion`); a conflict returns the
  current record. Index entries and the tenant's record count change in the same atomic commit as
  the record.
- Pages hold at most 50 records; queries are equality on a declared index (at most 4 per
  collection), nothing else.
- A feature touches only collections it declares and its installation grants.
- A collection's schema may only change additively (new optional properties); its indexes are
  fixed. Data persists across feature revisions and rollbacks. Records are never deleted in
  Phase 2.

**Custom adapters.** Implement `get`, `commit` (atomic compare-and-set batch) and `scan` (ordered
prefix scan) from the `StorageAdapter` type, then run the conformance suite, which also checks
tenant isolation through the SDK on top of your adapter:

```ts
import { describeStorageAdapter } from '@adaptive/server/testing';
import { describe, it } from 'vitest';

describeStorageAdapter('my adapter', async () => ({ adapter: myAdapter(), cleanup }), {
  describe,
  it,
});
```

## Testing your integration: `@adaptive/server/testing`

A fake runtime for host tests, on an ephemeral loopback port. It authenticates exactly like the
real runtime, using the protocol's reference implementation: the four signature headers once
each, a known key id, a timestamp within 30 s, the HMAC over the received bytes and an unseen
nonce, else `401` with an empty body. Every answer to a verified request carries the response
MAC, and every envelope and answer is validated as a protocol document. So a host test passes
only with requests the real runtime would accept, and the SDK accepts the fake's answers only
because they are authentic.

```ts
import { decisions, startFakeRuntime } from '@adaptive/server/testing';

const runtime = await startFakeRuntime(); // random key; runtime.config = { url, keyId, secret }
const adaptive = createAdaptiveServer({ ...options, runtime: runtime.config });

runtime.decide = () => decisions.denied('3 verified photos required', { reasonCode: 'photos' });
runtime.decide = (call) =>
  call.context.tenantId === 'tenant-a' ? decisions.denied('no') : decisions.allowed();
runtime.decide = () => decisions.unavailable('trap'); // or decisions.status(503), { ...d, delayMs: 300 }
runtime.panels = (call) => [/* resolved panels for slot calls */];
expect(runtime.calls[0]).toMatchObject({ hook: 'job.beforeComplete', input: snapshot });
runtime.impostor = true; // answers "allowed" without the key: the SDK must fail closed
runtime.reset(); // between tests
```

`calls` holds the verified guard envelopes (hook, version, the trusted context the SDK built, the
input), `slotCalls` the slot requests, `requests` every raw request. It is a separate entry point:
nothing from it is reachable from `@adaptive/server` (checked by a test).

## Logging

Pass `logger: { debug?, info?, warn, error }`; each receives an event name and flat fields
(traceId, diagnosticId, names, kinds, statuses, timings). Secrets, signatures, guard input, slot
context and resource data are never logged.

## TLS: 1.3 only, post-quantum key exchange

The runtime link is plain HTTP on loopback or a private network, authenticated by MACs. If a
deployment adds TLS as defense in depth, an `https:` `runtime.url` always means TLS 1.3 with
X25519MLKEM768 ([ADR-0010](../../docs/adr/0010-cryptography-policy.md)); pass a private CA as
`runtime.tls.ca`. A runtime that offers TLS 1.2 or only classical groups is `unreachable`.

`@adaptive/server/tls` gives the same policy to the host's other TLS clients:

```ts
import { postgresTlsConfig, secureTlsOptions } from '@adaptive/server/tls';

// node-postgres: spread it; TLS parameters left in the URL would override `ssl`
const pool = new Pool({ ...postgresTlsConfig(process.env.DATABASE_URL!), max: 10 });
// node:tls / node:https
const agent = new https.Agent(secureTlsOptions({ ca: privateCaPem }));
```

`secureTlsOptions` sets `minVersion`/`maxVersion` `TLSv1.3`, limits groups to X25519MLKEM768
(or pure `MLKEM768`/`MLKEM1024` on request) and keeps certificate verification on.
`postgresTlsConfig` accepts `sslmode` only as `verify-full` or absent and reads `sslrootcert` as the
CA. Evidence: `docs/phase1/pq-tls.md`.
