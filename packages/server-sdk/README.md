# @adaptive/server

Host **backend** SDK: register a contract, evaluate guards on the authoritative mutation path, and
serve the same-origin slot route for `@adaptive/react`. Server-only, Node ≥ 26, framework-neutral
(Web Fetch `Request`/`Response`). Status: Phase 1. Every protocol document the SDK sends or
receives (`contract-bundle`, `guard-envelope`, `evaluation-outcome`, `slot-request`,
`slot-resolution`, `slot-response`, `runtime-health`) is typed and validated by
`@adaptive/protocol` (limits → parse → schema → semantic); the document types the host sees
(`SlotResponse`, `SlotPanel`, `UiTree`, `UiNode`, `RuntimeHealth`) are re-exported from there.

`runtime.secret` is lowercase hex of at least 32 bytes, the same format as a secret in the
runtime's `ADAPTIVE_RUNTIME_KEYS=id:hexsecret`, or raw bytes. Requests are signed with
HMAC-SHA256 over `METHOD\nPATH\nTIMESTAMP\nNONCE\nBODY_SHA256_HEX\n` by the protocol's reference
implementation (`@adaptive/protocol/signing`, specified under "Runtime private API" in
`protocol/README.md`).

```ts
// adaptive.ts — server-only
import { createAdaptiveServer } from '@adaptive/server';
import { z } from 'zod';

export const adaptive = createAdaptiveServer({
  appId: 'app_fieldservice',
  environment: 'development',
  runtime: {
    url: process.env.ADAPTIVE_RUNTIME_URL!,
    keyId: 'host-1',
    secret: process.env.ADAPTIVE_RUNTIME_SECRET!,
  },
  // Tenant and actor from YOUR verified session. Return null when there is none.
  resolveContext: async (request) => getVerifiedHostContext(request),
  permissions: { 'jobs.read': { description: 'Read jobs' } },
});

adaptive.resource('jobs.get', {
  version: '1.0.0',
  description: 'One job by id.',
  input: z.object({ jobId: z.string() }),
  output: JobViewSchema,
  permissions: ['jobs.read'],
  authorize: ({ actor, input }) => canReadJob(actor, input.jobId), // must return exactly true
  resolve: ({ tenantId, input }) => getTenantJob(tenantId, input.jobId),
});

export const beforeComplete = adaptive.hook('job.beforeComplete', {
  version: '1.0.0',
  description: 'Runs inside completeJob before commit.',
  input: CompletionInputSchema, // business data only; the actor travels in the trusted context
  mode: 'guard',
  failurePolicy: 'deny',
  deadlineMs: 100,
});

adaptive.slot('job.details.sidebar', {
  version: '1.0.0',
  description: 'Sidebar of the job details page.',
  context: z.object({ jobId: z.string() }),
});
```

```ts
// inside the authoritative completeJob service, after your own checks, before commit
await beforeComplete.assertAllowed(snapshot, { context: { tenantId, actor: { id, roles } } });
// or: const decision = await adaptive.evaluateGuard('job.beforeComplete', snapshot, { context });
//     if (!decision.allowed) …
```

```ts
// app/api/adaptive/slots/route.ts (Next.js)
export const POST = (request: Request) => adaptive.handleSlotRequest(request);
```

```ts
// scripts/export-contract.ts
const { digest } = await adaptive.writeContract('contracts/fieldservice.contract.json');
```

## Guards fail closed

`evaluateGuard` never throws and returns `allowed: true` only for a schema-valid `allowed`
`evaluation-outcome` from the runtime, with the request's traceId, before the deadline. Everything
else is `unavailable` and must block like a denial (`assertAllowed` throws `GuardDeniedError` or
`GuardUnavailableError`). The deadline covers validation and the runtime round trip and is capped
at the hook's `deadlineMs` (≤ 100 ms).

Guard input is validated against the hook's input schema before anything is sent. Values that are
not protocol JSON fail closed as `invalid_input`: **lone surrogates are rejected, never replaced**
(silently rewriting data a guard decides on is worse than blocking), as are `Date`, `Map`,
bigints, non-finite numbers and class instances. Object members whose value is `undefined` are
dropped, as `JSON.stringify` does.

## Same-origin slot route: what the SDK does and what the host must do

The handler accepts only `POST` with `content-type: application/json`, a body ≤ 16 KiB
(configurable), and the header `x-adaptive-request: 1`. A cross-origin page cannot send that
header without a CORS preflight, which the route never answers. It also rejects requests whose
`Sec-Fetch-Site` is anything but `same-origin`, or whose `Origin` is not the route's own origin (or
one of `slotRoute.allowedOrigins`). Tenant and actor always come from `resolveContext`; the body
only names the slot and a context hint validated against the slot schema. Browsers receive
`{ panels }` or `{ error, diagnosticId? }`, never runtime URLs, credentials or raw errors.

The request body `{ slot, slotContext }` is **not a protocol document**: its schema and limits
(16 KiB by default, nesting depth 16; exactly those two members; `slot` uses the protocol's
primitive-name pattern; `slotContext` an object) are this SDK's choice and live in
`src/browser-slot-request.ts`. It is still read with the protocol's limit check and strict I-JSON
parser (no duplicate member names, no lone surrogates, no BOM).

The runtime's `slot-resolution` is validated by `@adaptive/protocol` (schema, unique panels, tree
limits, data keys equal to each tree's declared keys with the same resources), and so is the
`slot-response` the route returns. For each panel, every data call must name a registered resource; its
input is validated, `authorize` must return exactly `true`, then `resolve` runs and its output
must be a JSON object that matches the output schema. If any call of a panel fails, the whole
panel is dropped and logged under its `diagnosticId`: the browser never gets partial data. A
runtime failure or invalid resolution is a `503 { error: 'unavailable', diagnosticId }`.

The host must additionally:

- Authenticate in `resolveContext` from its own session (cookie, token) and return `null` without
  one. Never read tenant or actor from the body, query string or headers the browser controls.
- Use `SameSite=Lax` or `Strict` session cookies and never enable CORS on this route.
- Set `slotRoute.allowedOrigins` when a proxy or platform changes `request.url` (TLS termination,
  internal host names); otherwise legitimate requests get 403.
- Enforce authorization in each resource's `authorize` (it must return exactly `true`) and scope
  `resolve` to `tenantId`.
- Rate-limit the route like any other authenticated endpoint, and keep runtime credentials in
  server-only configuration.

## Schemas: JSON Schema 2020-12 or Zod 4

Raw JSON Schema is used as is (self-contained: only local `#…` references). Zod 4 schemas are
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
