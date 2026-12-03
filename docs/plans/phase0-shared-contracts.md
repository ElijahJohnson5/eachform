# Phase 0 shared draft contracts

**Status:** superseded. The canonical definitions now live in `protocol/schemas/` (WP-C, merged).
Read those and `protocol/README.md`. This page is kept as the record of the draft WP-B and WP-C
started from.

Differences in the canonical schema compared with this draft:

- Evaluation outcome: `reasons` is required on every variant (`[]` when allowed, 1–32 when denied,
  0–32 prior denials when unavailable). `unavailable.feature` is optional for call-level failures
  such as `input_too_large` and `not_verified`. `traceId` is required. Precedence is tentatively
  unavailable > denied.
- Guard result: optional fields must be absent, not `null`. `message` is measured in Unicode code
  points. Depth limit 4.
- Envelope: `protocol` must be the integer 1, all five context fields are required, `traceId` is
  32 lowercase hex characters, and field patterns are stricter.
- `job.beforeComplete` input: `supervisorApproval` is required but may be `null`. `status` is a
  pattern, not an enum. At most 100 photo refs.

Spec refs: §4.3, §5.2, §12.

## Guard invocation envelope (host → runtime → guest)

The host builds this snapshot **before** evaluation (spec §4.3). The guest receives it as its only
input. Context fields come from the host's verified session, never from browser input.

```json
{
  "protocol": 1,
  "hook": "job.beforeComplete",
  "hookVersion": "1.0.0",
  "context": {
    "appId": "app_01J...",
    "environment": "development",
    "tenantId": "tenant-a",
    "actor": { "id": "user_123", "roles": ["technician"] },
    "traceId": "4bf92f3577b34da6a3ce929d0e0e4736"
  },
  "input": { "...": "hook-specific snapshot, see below" }
}
```

Limits: the serialized envelope is ≤ 64 KiB (spec §5.3). Unknown top-level fields are rejected.

## Guard result (guest → runtime)

```json
{
  "allowed": false,
  "reasonCode": "compliance.photos_missing",
  "message": "3 verified photos required"
}
```

- `allowed`: boolean, required.
- `reasonCode`: optional, `^[a-z0-9_.-]{1,64}$`.
- `message`: optional, ≤ 500 chars.
- No other fields allowed. The serialized result is ≤ 16 KiB. Anything else counts as **invalid output**.

## Evaluation outcome (runtime → host SDK)

The runtime aggregates all enabled guards for the hook. Deny wins. Guards are evaluated in stable
feature-id order (spec §5.2).

```json
{
  "outcome": "denied",
  "reasons": [
    {
      "feature": "installation-compliance",
      "reasonCode": "compliance.photos_missing",
      "message": "..."
    }
  ],
  "generation": 7,
  "traceId": "4bf92f3577b34da6a3ce929d0e0e4736"
}
```

- `outcome`: `"allowed" | "denied" | "unavailable"`.
- When the outcome is `unavailable`, `unavailable` is
  `{ "kind": "timeout" | "trap" | "invalid_output" | "limit_exceeded" | "input_too_large" | "not_verified", "feature": "..." }`.
  On a required guard the host treats `unavailable` as deny (fail closed). The runtime never maps it to allowed.
- An empty install set means allowed, **only** when the installation state is known (spec §4.3:
  "never equate unavailable registry with no installed feature").

## `job.beforeComplete` v1.0.0 input (reference demo, spec §12)

```json
{
  "job": { "id": "job_1", "kind": "commercial", "valueCents": 500001, "status": "in_progress" },
  "evidence": {
    "verifiedPhotoRefs": [{ "id": "ph_1" }, { "id": "ph_2" }, { "id": "ph_3" }],
    "checklistComplete": true,
    "supervisorApproval": { "approved": true, "approverId": "user_9" }
  }
}
```

- `kind`: `"commercial" | "standard"`. `valueCents` is an integer ≥ 0.
- `supervisorApproval` may be `null`. Evidence fields are host-verified records (spec §4.3, §12).

**Reference rule for the `installation-compliance` guard (tentative):** a `commercial` job with
`valueCents > 500000` (strictly over $5,000.00) is allowed only if it has **all** of these:
≥ 3 `verifiedPhotoRefs`, `checklistComplete: true`, and `supervisorApproval.approved: true`.
Otherwise it is denied, with the first failing reason code from
`compliance.photos_missing`, `compliance.checklist_incomplete` or `compliance.supervisor_approval_missing`.
`standard` jobs and jobs ≤ 500000 cents are allowed.
Boundary fixtures must cover 500000 (allowed without evidence) and 500001 (denied without evidence).
The spec's wording ("3 photos, completed checklist or approved supervisor") is ambiguous. This
draft reads it as _all three required_, and that reading is flagged as an open question.
