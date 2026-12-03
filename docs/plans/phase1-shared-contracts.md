# Phase 1 shared draft contracts

**Status:** tentative draft for P1-B (server SDK), P1-C (runtime API), P1-D (React SDK) and
P1-P (protocol). P1-P owns the canonical schemas in `protocol/schemas/`. Any change P1-P makes
must be listed in its report, and the orchestrator reconciles the other packages at merge. Existing
v1 documents (guard envelope, guard result, evaluation outcome, contract bundle, feature manifest)
are unchanged unless a change is noted here.

## 1. Runtime private API (SDK → runtime)

HTTP/1.1 JSON over loopback or a private network. Base path `/v1`. Bodies use the protocol JSON
profile (`protocol/README.md`): no duplicate keys, size limits checked before parsing.

### Authentication: signed requests

Every request except `GET /v1/health` carries these headers:

| Header                 | Value                                                       |
| ---------------------- | ----------------------------------------------------------- |
| `x-adaptive-key-id`    | Key identifier, `^[a-z0-9-]{1,32}$`, so keys can be rotated |
| `x-adaptive-timestamp` | Unix time in milliseconds                                   |
| `x-adaptive-nonce`     | 32 lowercase hex characters (128 random bits)               |
| `x-adaptive-signature` | `v1=` + lowercase hex HMAC-SHA256                           |

The string to sign is these five fields, each followed by `\n`: `METHOD`, `PATH` (no query
string), `timestamp`, `nonce`, and the lowercase hex sha256 of the raw body bytes (the hash of
the empty string if there is no body).

The runtime rejects a request with 401 and an empty body if any of these hold:

- The key is unknown.
- The signature doesn't match. Compare it in constant time.
- The timestamp is more than 30 s away from the runtime's clock.
- The nonce was already seen within the skew window. Keep a bounded cache.

Secrets are at least 32 bytes and come from the environment (`ADAPTIVE_RUNTIME_KEYS` =
`id:hexsecret[,id:hexsecret]`). They are never logged and never sent to browsers.

### `POST /v1/evaluate-guard`

- **Request body:** a `guard-envelope` document (unchanged).
- **Response:** `200` with an `evaluation-outcome` document. Evaluation failures, including
  invalid input, unknown hook and unknown installation state, are `unavailable` outcomes with
  status 200.
- **Non-200 responses:** `400` (malformed or oversize body), `401` (auth), `503` (installation
  state unknown, e.g. config not loaded). The SDK treats every non-200 response, timeout or
  transport error as `unavailable`, so a required guard fails closed.
- The runtime finds the guards installed for `(context.appId, context.environment,
  context.tenantId)` that declare `hook`. It validates `input` against the hook's input schema from
  the contract bundle, and a failure is `invalid_input`. It then evaluates the guards, applies the
  per-hook budget and stamps `generation`.
- An empty install set means `allowed`, but only when the installation state is known.

### `POST /v1/resolve-slot`

Request (`slot-request`):

```json
{
  "protocol": 1,
  "slot": "job.details.sidebar",
  "slotVersion": "1.0.0",
  "context": {
    "appId": "...",
    "environment": "development",
    "tenantId": "tenant-a",
    "actor": { "id": "u1", "roles": ["technician"] },
    "traceId": "<32 hex>"
  },
  "slotContext": { "jobId": "job_123" }
}
```

`context` has the same shape and rules as the guard envelope context. `slotContext` must validate
against the slot's `context` schema in the contract bundle.

Response (`slot-resolution`):

```json
{
  "generation": 1,
  "traceId": "<32 hex>",
  "panels": [
    {
      "feature": "installation-compliance",
      "panelId": "inspection-panel",
      "tree": { "...": "ui-tree document, §3" },
      "data": {
        "job": { "resource": "jobs.get", "input": { "jobId": "job_123" } }
      }
    }
  ]
}
```

- `data` lists the resource calls the panel needs. The runtime has already substituted
  `{ "bind": "slot.<field>" }` templates from `slotContext`. Every resource named here must be in
  the feature manifest's `requires.resources` **and** granted to the installation. The runtime
  enforces this, and the SDK checks again.
- The runtime **never** calls host resources (spec §8). The server SDK resolves `data` in the host
  process using the registered resource resolvers and their `authorize` functions.
- If no panel is installed for the tenant, `panels` is `[]`.

### `GET /v1/health`

Unauthenticated. Returns only non-sensitive state:

```json
{
  "status": "ok",
  "protocol": 1,
  "installationState": "known",
  "generation": 1,
  "runtimeVersion": "0.1.0"
}
```

`installationState` is `known` or `unknown`.

## 2. Local installation config (runtime, Phase 1 only)

`adaptive.local.json` replaces signed snapshots until Phase 3. The runtime reads it at startup
from `ADAPTIVE_LOCAL_CONFIG` and refuses to start if it is invalid.

```json
{
  "protocol": 1,
  "appId": "app_fieldservice",
  "environment": "development",
  "generation": 1,
  "contract": "contracts/fieldservice.contract.json",
  "features": {
    "installation-compliance": { "bundle": "features/installation-compliance" }
  },
  "installations": [
    { "tenantId": "tenant-a", "feature": "installation-compliance", "grants": ["jobs.read"] }
  ]
}
```

- Paths are relative to the config file's directory, and `..` is not allowed.
- A bundle directory holds `manifest.json` (a `feature-manifest` document) plus the files it
  references (UI trees, compiled `.wasm` guards). Each referenced file's sha256 must match the
  manifest's digest.
- Tenants with no listed installation have no features, and that state is _known_.
- Grants must be a subset of the manifest's `permissions` and of the contract's declared
  permissions.

## 3. UI tree (minimal subset)

`ui-tree` document:

```json
{
  "protocol": 1,
  "data": {
    "job": { "resource": "jobs.get", "input": { "jobId": { "bind": "slot.jobId" } } }
  },
  "root": {
    "type": "stack",
    "children": [
      { "type": "text", "value": "Installation compliance", "tone": "strong" },
      {
        "type": "when",
        "test": { "gt": [{ "bind": "data.job.valueCents" }, 500000] },
        "then": {
          "type": "alert",
          "tone": "warning",
          "body": "Over $5,000: photos, checklist and supervisor approval required"
        }
      },
      {
        "type": "keyValue",
        "items": [{ "label": "Status", "value": { "bind": "data.job.status" } }]
      }
    ]
  }
}
```

### Node types

| Type       | Fields                                                                             |
| ---------- | ---------------------------------------------------------------------------------- |
| `stack`    | `children` (array of nodes); optional `gap`: `sm`, `md` or `lg`                    |
| `text`     | `value` (expression); optional `tone`: `default`, `muted` or `strong`              |
| `badge`    | `value` (expression); optional `tone`: `neutral`, `success`, `warning` or `danger` |
| `alert`    | `tone`: `info`, `success`, `warning` or `danger`; `body`; optional `title`         |
| `keyValue` | `items`: array of `{label, value}`                                                 |
| `when`     | `test` (condition), `then` (node), optional `else` (node)                          |

### Expressions and conditions

- An **expression** is a string literal (≤ 500 code points, under the `message` character rules)
  or a number, boolean or null literal. It can also be `{ "bind": path }`, where `path` matches
  `^(data|slot)(\.[A-Za-z][A-Za-z0-9]*){1,6}$`.
- A **condition** is one of `{ "eq": [e, e] }`, `{ "ne": [e, e] }`, `{ "gt": [e, number] }`,
  `{ "lt": [e, number] }`, `{ "truthy": e }`, `{ "not": cond }`, `{ "all": [cond...] }` or
  `{ "any": [cond...] }`. Conditions nest at most 4 deep.
- Missing bound values are `null`. Nothing is evaluated as code, and there is no HTML, CSS, URL or
  event handler in v1.

### Limits

At most 200 nodes, depth at most 12, and 16 KiB serialized. Both the SDK and the renderer validate
trees.

## 4. Slot data returned to the browser (server SDK → React SDK)

This is the same-origin route's response, e.g. `POST /api/adaptive/slots` with body
`{ "slot": "...", "slotContext": {...} }`:

```json
{
  "panels": [
    {
      "feature": "installation-compliance",
      "panelId": "inspection-panel",
      "diagnosticId": "<32 hex>",
      "tree": { "...": "ui-tree" },
      "data": {
        "job": { "...": "resource output, validated against the resource's output schema" }
      }
    }
  ]
}
```

- The server SDK derives tenant and actor from its trusted `resolveContext(request)`, **never**
  from the body. It treats `slotContext` as a hint and validates it against the slot schema.
- A resource call that fails or is unauthorized drops that panel and logs its `diagnosticId`. The
  host page never breaks.
- The browser never receives runtime credentials, runtime URLs or raw diagnostics.

## 5. Contract additions (contract bundle)

- Slots gain a `context` schema reference, which already exists as an optional field. Phase 1
  requires it.
- Hooks keep `failurePolicy: "deny"` only and `deadlineMs` ≤ 100 (unchanged).
- The `jobs.get` resource for the reference app takes input `{ jobId }` and returns
  `{ id, kind, valueCents, status, photoCount, checklistComplete, supervisorApproved }`. P1-E
  finalizes it.
