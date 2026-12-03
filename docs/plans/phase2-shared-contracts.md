# Phase 2 shared draft contracts

> **Superseded (P2-I, 2026-12-03).** This was the tentative draft the Phase 2 work packages built
> against in parallel. The canonical contracts are now:
>
> - `protocol/README.md`: "UI trees" (record sources, forms, fields, lists, buttons), "Feature
>   storage" (collections, records, compatibility), "Slot resolutions" (record reads, `collections`,
>   `forms`, `actions` in `resolve-slot`), "Submitting" (`submit-request`, `submit-response`,
>   `submit-problem`, `action-audit-event`) and "Local installation config" (digest pins);
> - `protocol/schemas/` and `protocol/fixtures/`, asserted by Rust and TypeScript;
> - ADR-0005 ("Phase 2 additions") for the decisions, and ADR-0011 for storage in the SDK;
> - `packages/server-sdk/README.md`, `packages/react-sdk/README.md` and `infra/runtime/README.md`
>   for each side's behaviour.
>
> Where they differ from this draft, the canonical documents win. The main differences: a slot
> response binds a record source to the whole record (`{ id, version, createdAt, updatedAt,
> updatedBy, body }`, fields at `data.<key>.body.<field>`) and has no `forms` member; buttons have an
> `id` and a press sends only `buttonId`; collections require `indexes`, `maxRecordBytes` and
> `maxRecordsPerTenant` (no defaults) and may add indexes on new properties; the runtime substitutes
> record ids and returns record reads, collections, forms and actions in `slot-resolution` (there is
> no separate panel endpoint); 422 problems carry `errors: [{ field, message }]`. The text below is
> kept unchanged as the record of what the work packages started from.

**Status:** superseded draft for P2-S (SDK storage), P2-A (SDK actions and submit route), P2-U
(React SDK), P2-C (runtime) and P2-P (protocol). Decisions: [phase2-plan.md](phase2-plan.md),
[ADR-0011](../adr/0011-feature-storage-behind-sdk-adapters.md) (storage in the SDK behind
adapters), ADR-0006, ADR-0010.

## 1. Feature storage declaration (manifest)

The manifest's `storage` entry points at a `feature-storage` document (a file ref with digest):

```json
{
  "protocol": 1,
  "collections": {
    "inspections": {
      "version": 1,
      "record": { "...": "JSON Schema 2020-12, type object, additionalProperties false" },
      "indexes": ["jobId"],
      "maxRecordBytes": 8192,
      "maxRecordsPerTenant": 100000
    }
  }
}
```

- **Collection names:** `^[a-z][a-zA-Z0-9]{0,31}$`, at most 16 per feature.
- **Indexes:** names of top-level scalar fields of the record schema (string, integer or boolean),
  at most 4 per collection.
- **Versions:** a new collection `version` must be **additive**. Only new optional properties are
  allowed. No removals, type changes or new `required` entries; the SDK checks this when a new
  revision's schema meets existing records.
- **Records** carry system fields the SDK manages: `id` (`^[A-Za-z0-9_-]{1,64}$`), `version`
  (integer ≥ 1), `createdAt`, `updatedAt` and `updatedBy` (actor id). They live outside the record
  body.

## 2. Storage adapter contract (SDK, ADR-0011)

Adapters store opaque, versioned values and know nothing about tenants or schemas.

```ts
interface StorageAdapter {
  get(key: string): Promise<{ value: Uint8Array; version: number } | null>;
  /** Atomic: every op applies or none. expectedVersion null = must not exist. */
  commit(
    ops: Array<{ key: string; value: Uint8Array | null; expectedVersion: number | null }>,
  ): Promise<{ ok: true; versions: number[] } | { ok: false; conflictIndex: number }>;
  scan(
    prefix: string,
    opts: { after?: string; limit: number },
  ): Promise<{ items: Array<{ key: string; value: Uint8Array; version: number }>; next?: string }>;
}
```

- **Keys are built only by the SDK.** The layout is
  `adaptive/v1/<appId>/<env>/<tenantId>/<feature>/<collection>/r/<recordId>`, with index entries
  under `.../i/<field>/<encodedValue>/<recordId>`. Every segment is length-checked and escaped.
- **Built-in adapters:** Postgres (one table: key text primary key, value bytea, version bigint),
  Redis (Lua compare-and-set), SQLite (`node:sqlite`) and in-memory.
- The SDK exports an adapter conformance suite: compare-and-set, atomic batches, scans and
  pagination, concurrent writers, large values, ordering.

## 3. UI tree additions

These extend the Phase 1 subset. All existing rules carry over: declarative, closed objects, limits,
no HTML, JS or URLs from data.

**Data sources** (`data` entries) gain a record source alongside the resource source:

```json
{ "inspection": { "record": { "collection": "inspections", "id": { "bind": "slot.jobId" } } } }
```

A missing record binds as `null`.

**New nodes:**

| Node       | Fields                                                                                                                                                      |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `form`     | `id` (kebab-case, unique in the tree), `submit` (below), `children`, optional `submitLabel` (string)                                                        |
| `checkbox` | `name` (field), `label`; initial value from optional `value` (expression)                                                                                   |
| `input`    | `name`, `label`, `inputType` (`text` or `number`), optional `maxLength` (≤ 500), `min`/`max` for number, optional `value`                                   |
| `select`   | `name`, `label`, `options` (1–32 entries of `{value: string, label: string}`), optional `value`                                                             |
| `list`     | `items` (bind to an array, at most 100 items rendered), `item` (node); inside, binds may use the path `item.*`                                              |
| `button`   | `label`, `action` (action name), `input` (map of field to literal, `slot.*` or `data.*` bind), optional `confirm` (string). An action trigger outside forms |

**Form submission:**

```json
{
  "submit": {
    "saveRecord": { "collection": "inspections", "id": { "bind": "slot.jobId" } },
    "thenAction": {
      "name": "jobs.recordInspection",
      "input": { "jobId": { "bind": "slot.jobId" }, "complete": { "bind": "form.allChecked" } }
    }
  }
}
```

- Field names are `^[a-z][a-zA-Z0-9]{0,31}$`.
- A form's field set must match the collection's record schema: every field exists with a
  compatible type, and required properties are covered.
- `form.<name>` binds read submitted values. They are allowed only in `thenAction.input`.
- `saveRecord` and `thenAction` are each optional, but at least one must be present.

## 4. Submitting (browser → host → runtime)

The browser sends `POST /api/adaptive/submit` (same origin, same CSRF header and `allowedOrigins`
rules as the slot route):

```json
{
  "slot": "job.details.sidebar",
  "slotContext": { "jobId": "job_1" },
  "feature": "installation-compliance",
  "panelId": "inspection-panel",
  "formId": "inspection",
  "values": { "photos": true, "wiring": true },
  "expectedVersion": 3,
  "idempotencyKey": "<32 lowercase hex, generated per submit attempt>"
}
```

**Server SDK steps:**

1. Derive the tenant and actor from `resolveContext`. Never use the body for identity.
2. Re-resolve the slot through the runtime (`resolve-slot`, signed and MACed) to get the
   authoritative tree and grants. Never trust a tree sent by the browser.
3. Find the form and validate `values` against the form fields **and** the collection schema.
4. Run the record write and the action, in this order:
   1. Write the record with compare-and-set against `expectedVersion`. A version conflict returns
      409 with the current record.
   2. If `thenAction` is set, call the host action with its mapped input. Host `authorize` runs
      first, and the call is idempotent by key.
5. Return 200 with the refreshed panel (same shape as a `slot-response` panel). Errors use problem
   details (DX1 helpers).

**The runtime** checks every `record` source, `saveRecord` and `button`/`thenAction` reference when
it loads a bundle and when it resolves a slot:

- the collection is declared in the feature's storage;
- the action is in the manifest's `requires.actions` and covered by the installation's grants;
- the action is in the slot's host allowlist.

The SDK checks the same things again.

## 5. Actions (server SDK, spec §4.5)

```ts
adaptive.action('jobs.recordInspection', {
  version: '1.0.0',
  description,
  input,
  output,
  permissions: ['inspections.write'],
  authorize: ({ context, host, input }) => true | authorized(value) | false,
  run: ({ context, host, input, authorized, idempotencyKey }) => output,
});
```

- **Required for every call:** the host's authorization, a trusted tenant, an idempotency key,
  and an audit event through the host's `onAudit` callback. The event records the actor, action,
  scope, input digest, outcome and trace id, never raw input values.
- **Idempotency:** the SDK stores the result per (tenant, action, key) for 24 h through the
  storage adapter, so a replayed key returns the stored result without running again.
- **Allowlist:** slots allowlist actions as they do resources:
  `slot(name, { resources: [...], actions: [...] })`.
- Guards still cannot call actions or storage.

## 6. Limits (initial)

| Limit                                                           | Value                                          |
| --------------------------------------------------------------- | ---------------------------------------------- |
| Record body                                                     | ≤ 8 KiB by default (`maxRecordBytes` ≤ 64 KiB) |
| Submit body                                                     | ≤ 16 KiB                                       |
| Forms per tree                                                  | ≤ 4                                            |
| Fields per form                                                 | ≤ 32                                           |
| Record sources per tree                                         | ≤ 4                                            |
| Page size for list scans                                        | ≤ 50                                           |
| Indexed equality queries per data source (no free-form queries) | 1                                              |
