# Runtime sidecar

`eachform-runtime` (`crates/runtime`) is the customer-adjacent sidecar (ADR-0003). It serves the
private API specified in `protocol/README.md` ("Runtime private API"). It reads its installations
either from a local `local-installation-config` file (**local mode**, Phase 1) or from signed
installation snapshots it pulls from the control plane (**managed mode**, Phase 3; see "Managed
mode" below and `docs/phase3/runtime-sync.md`). Request and response bodies are the
protocol's documents (`crates/protocol`), and requests are signed with
`eachform_protocol::signing`. Only the host backend may call it. It has no public
endpoint, and the browser never talks to it.

## Run it

With compose (from the repository root):

```sh
export EACHFORM_RUNTIME_KEYS="local:$(openssl rand -hex 32)"   # or put it in .env
docker compose -f infra/compose.yml -f infra/compose.runtime.yml up -d --wait runtime
curl -s http://127.0.0.1:7171/v1/health
```

`infra/compose.runtime.yml` builds `infra/runtime/Dockerfile` and mounts
`${EACHFORM_RUNTIME_CONFIG_DIR:-./runtime/example}` read-only at `/etc/eachform`. The example is
a UI-only bundle that lets the container start with a known state. Point
`EACHFORM_RUNTIME_CONFIG_DIR` (relative to `infra/`, or absolute) at a directory holding a real
`eachform.local.json` and its bundles. The host backend uses the same key id and secret to sign
its requests.

Without Docker:

```sh
cargo build -p eachform-runtime
EACHFORM_RUNTIME_KEYS=local:<64 hex> target/debug/eachform-runtime serve --config path/to/eachform.local.json
```

| Variable                         | Default                                                                         | Meaning                                                                                |
| -------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `EACHFORM_RUNTIME_KEYS`          | (required)                                                                      | `id:hexsecret[,id:hexsecret]`; id `^[a-z0-9-]{1,32}$`, lowercase hex secret ≥ 32 bytes |
| `EACHFORM_LOCAL_CONFIG`          | (none; the image's command passes `--config /etc/eachform/eachform.local.json`) | Config file when `--config` is not given                                               |
| `EACHFORM_RUNTIME_LISTEN`        | `127.0.0.1:7171` (image: `0.0.0.0:7171`)                                        | Listen address when `--listen` is not given                                            |
| `EACHFORM_RUNTIME_LOG`           | `info`                                                                          | `error`, `warn`, `info`, `debug` or `trace`                                            |
| `EACHFORM_RUNTIME_LOG_FORMAT`    | `text` (image: `json`)                                                          | Structured logs on stderr                                                              |
| `EACHFORM_RUNTIME_ALLOWED_HOSTS` | (none)                                                                          | Extra host names (comma-separated, no ports) that `GET /v1/health` accepts in `Host`   |

Signals: `SIGTERM`/`SIGINT` stop accepting and drain in-flight requests (10 s grace). `SIGHUP`
reloads the configuration. If the reload fails, or does not finish within 60 s (a watchdog, for
example against a stalled filesystem), the installation state becomes `unknown` and guard and
slot requests answer 503 until a reload succeeds. A reload that finishes after its watchdog is
discarded, and later SIGHUPs are not queued behind it. There is no fallback to "nothing
installed" (spec §10).

## Managed mode

```sh
eachform-runtime serve \
  --control-plane https://eachform.example.com \
  --environment-id 0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b \
  --credential-file /etc/eachform/runtime-credential \
  --trust-root /etc/eachform/trust-root.json \
  --cache-dir /var/lib/eachform \
  [--policy-file /etc/eachform/eachform.policy.json] [--poll-interval 30] \
  [--ca-file /etc/eachform/ca.pem] [--allow-plain-http] [--listen 127.0.0.1:7171]
```

`--control-plane` selects managed mode and excludes `--config`. Every flag has a variable:

| Flag                 | Variable                           | Meaning                                                                        |
| -------------------- | ---------------------------------- | ------------------------------------------------------------------------------ |
| `--control-plane`    | `EACHFORM_CONTROL_PLANE_URL`       | Control-plane base URL, `https://host[:port][/prefix]`                         |
| `--environment-id`   | `EACHFORM_ENVIRONMENT_ID`          | The environment served (UUIDv7); snapshots for any other are refused           |
| `--credential-file`  | `EACHFORM_RUNTIME_CREDENTIAL_FILE` | File holding the runtime credential (one printable token, at most 4 KiB)       |
| `--trust-root`       | `EACHFORM_TRUST_ROOT`              | The `trust-root` file (SLH-DSA root public keys) from the operator             |
| `--cache-dir`        | `EACHFORM_RUNTIME_CACHE_DIR`       | Verified snapshots, artifacts and blobs (below)                                |
| `--policy-file`      | `EACHFORM_POLICY_FILE`             | The local kill switch, in both modes (below)                                   |
| `--poll-interval`    | `EACHFORM_POLL_INTERVAL`           | Seconds between polls, 1–3600 (default 30, jittered ±10 %)                     |
| `--ca-file`          | `EACHFORM_CONTROL_PLANE_CA_FILE`   | PEM CA bundle for `https` instead of the system roots                          |
| `--allow-plain-http` | `EACHFORM_ALLOW_PLAIN_HTTP=1`      | Allow `http://` to a non-loopback host (development only; loopback always may) |

- **Transport.** `https` uses rustls with aws-lc-rs, TLS 1.3 only and X25519MLKEM768 only
  (ADR-0010), so a control plane without ML-KEM hybrid key exchange cannot be reached. Every
  request carries `Authorization: Bearer <credential>`, a fresh `x-trace-id` and a timeout
  (30 s; 300 s per blob). Bodies are bounded by their protocol limits (blobs by their declared
  size, at most 64 MiB).
- **Sync.** The runtime polls `GET /api/v1/runtime/snapshots/latest` with `If-None-Match` set to
  the active envelope's digest. While the control plane is unreachable it backs off exponentially
  (1 s doubling, at most 300 s, jittered) and keeps serving. A new snapshot is accepted only if
  every ADR-0008 rule holds (`docs/phase3/runtime-sync.md` lists them with their refusal codes):
  both envelopes verify under the trust root at the current time, the environment matches, the
  protocol is supported, the lease has not ended, the index belongs to the snapshot, the
  generation is above the active one and the highest ever activated (equal and identical is a
  no-op), and every artifact envelope and blob verifies. The whole generation is then built and
  checked like a local configuration (`verify_feature_bundle`, grants, collections) before one
  atomic swap. Any failure keeps the last-known-good generation and is reported as `lastError`.
- **Ack.** `POST /api/v1/runtime/ack` (`runtime-ack`) after every attempt that changed something,
  whenever the reported state changes (a lease ending: `active` → `expired`), as soon as the
  control plane answers again after an outage (acks sent during it were lost, e.g. a kill-switch
  change made offline), and every 5 minutes; each is tried three times in the background and
  serving never waits on it. It
  reports the state, the active and previous generations, `lastError` (kept until an activation
  succeeds) and the kill switch.
- **Restart.** The cached active generation (else the previous one) is re-verified completely,
  signatures and object hashes included, before it serves. Nothing valid means state `unknown`.
- **Container.** The compose service is `read_only`: mount a writable volume owned by UID 65532
  at the cache directory, and the credential and trust root read-only.

### States

| Mode    | State   | Guards (`evaluate-guard`)                                  | Slots (`resolve-slot`) | Health `state` | Ack `state` |
| ------- | ------- | ---------------------------------------------------------- | ---------------------- | -------------- | ----------- |
| local   | active  | evaluated                                                  | panels                 | `active`       | (no ack)    |
| local   | unknown | 503 (reload failed)                                        | 503                    | `unknown`      | (no ack)    |
| managed | active  | evaluated                                                  | panels                 | `active`       | `active`    |
| managed | expired | 200 `unavailable` `snapshot_expired` (with the generation) | no panels              | `expired`      | `expired`   |
| managed | unknown | 200 `unavailable` `state_unknown` (nothing valid yet)      | no panels              | `unknown`      | `unknown`   |
| managed | error   | whatever is still served (one of the rows above)           | as served              | as served      | `error`     |

`expired` starts at `now >= notAfter` of the active snapshot (the host operator's clock is
trusted, ADR-0008). `error` is an ack state only: the last sync, activation or restore failed and
the runtime keeps serving last-known-good (or nothing). `expired` outranks `error` in the ack.
Health also carries `mode` and, in managed mode, the lease's `notAfter`.

### Cache directory

```text
<cache-dir>/                      0700, owned by the runtime's user
  instance-id                     stable id reported in every ack (rt-<32 hex>)
  state.json                      {"active": G, "previous": P, "highest": {generation, snapshot}}
  generations/<G>/sync.json       the runtime-sync-response bytes of generation G
  artifacts/<hex>.json            signed artifact envelopes, by artifact digest
  blobs/<hex>                     artifact files and contracts, by sha256 of their bytes
  staging/<G>/                    the generation being built and verified; wiped at start
```

The runtime creates the directory with mode 0700 and refuses to start when it belongs to another
user or is group- or world-writable (a looser read mode is tightened to 0700). Files are written
atomically (temporary file, fsync, rename, directory fsync). Nothing read from the cache is
trusted: restore re-verifies all of it. Only the active and previous generations and what they
reference are kept; everything else is garbage-collected after each activation. `highest` is the
replay floor: it survives a fallback to the previous generation, so a replayed older snapshot is
still refused, while the highest one itself can be re-activated.

## Kill switch

`--policy-file` (`EACHFORM_POLICY_FILE`) names the host operator's `eachform.policy.json`
(protocol `kill-switch-policy`, ADR-0008), read in both modes without the control plane:

```json
{
  "protocol": 1,
  "deny": [{ "feature": "installation-compliance", "tenant": "tenant-a", "reason": "incident 42" }],
  "disable": [{ "feature": "inspection-panel", "reason": "bad release", "overrideRequired": true }]
}
```

- `deny` (feature, optional `tenant` and `hook`): matching guard evaluations answer `denied` with
  reason code `kill_switch` and the entry's reason. No guard runs.
- `disable` (feature, optional `tenant`): the feature's panels are withheld and its guards
  removed. Every guard is required (ADR-0006), so for a feature with guards the entry takes
  effect only with `overrideRequired: true`, and is then logged as a privileged action; without
  it the entry is ignored and reported (`kill_switch_override_required` in the ack).
- The file is read at start and re-read within 2 s of a change (size, mtime or content). Missing
  or invalid **at start**: every guard is denied (`kill_switch` per installed feature;
  `unavailable` `not_verified` for a tenant with none) and every panel withheld. Invalid
  **later**: the previous policy stays and the ack reports `kill_switch_invalid`. Without
  `--policy-file` there is no kill switch.
- In managed mode the ack's `killSwitch` member reports the policy's digest and entry count, and an
  ack is sent as soon as the policy or its error changes.

## Image

- Multi-stage: `rust:1.100.1-slim-trixie` builds `cargo build --release --locked -p eachform-runtime`,
  and the result runs on `gcr.io/distroless/cc-debian13:nonroot` (glibc and libgcc only, no
  shell). Both are pinned by digest.
- It runs as UID 65532. The compose service also sets `read_only`, `cap_drop: [ALL]` and
  `no-new-privileges`, and limits pids and memory.
- `/usr/local/bin/eachform-runtime` is the server, the health check (`eachform-runtime
  healthcheck`) and the sandbox's compile-budget probe (`__compile-probe`). The runtime starts
  that probe as a resource-limited child of its own executable, so the binary must keep its path
  and name.
- Inside the container the API listens on `0.0.0.0:7171` so services on the compose network can
  reach `http://runtime:7171`. Compose publishes it on `127.0.0.1` only, for a host backend
  running outside compose. Never publish it on a public interface.

## API

| Route                        | Auth   | 200 body                      | Other statuses     |
| ---------------------------- | ------ | ----------------------------- | ------------------ |
| `GET /v1/health`             | none   | `runtime-health`              | 405, 421           |
| `POST /v1/evaluate-guard`    | signed | `evaluation-outcome`          | 400, 401, 405, 503 |
| `POST /v1/resolve-slot`      | signed | `slot-resolution`             | 400, 401, 405, 503 |
| `GET /v1/installation-index` | signed | the index's `signed-envelope` | 400, 401, 404, 405 |

- **`installation-index`** (managed mode): the active snapshot's signed installation index,
  byte for byte, also after its lease ended (the SDK checks `notAfter` and the signature
  itself). A signed 404 `not_found` in local mode or before a snapshot is active.

- **401, empty body:** checked in the canonical order headers (missing, malformed or repeated) →
  key (unknown) → timestamp (more than 30 s off, the bound is inclusive, or older than the
  runtime's start) → signature (constant time) → nonce (already used while its timestamp is
  still acceptable). Nonces are recorded only after a valid signature. The reason is logged,
  never returned. See "Replay protection" below.
- **400 `{"error": …}`:** a query string (the signed path never has one), a `content-encoding`
  header, a body over 64 KiB (checked against `content-length` before reading and again while
  reading), or a body that doesn't decode. For slots it is also returned for a context from
  another app or environment, an unknown slot or slot version, or a `slotContext` that doesn't
  match the slot's schema.
- **503:** in local mode, the installation state is unknown (managed mode answers 200
  `unavailable` instead, see "States"), or the nonce cache partition of the request's
  tenant or key id is full of live nonces (fail closed, nothing is evicted).
- **Response MAC:** every response to a request whose signature verified (200, the 400s found
  after verification, 503) carries `x-eachform-key-id` and `x-eachform-response-signature`, an
  HMAC-SHA256 under a key derived from the request's secret (`protocol/README.md`, "Signed
  responses"). The SDK rejects a 200 without a valid one. 401s, the 400s sent before the
  signature is checked, 404, 405 and health never carry it, so health is advisory only.
- **421 `{"error": "host_not_allowed"}`:** health requested with a `Host` (or absolute-form
  target) that is not an IP literal, `localhost` or `*.localhost`, a single-label name such as
  the compose service name `runtime`, or a name in `EACHFORM_RUNTIME_ALLOWED_HOSTS` (for example
  a Kubernetes service FQDN), or without a `Host`. This stops a web page that rebinds its own
  DNS name to the runtime's address from reading health (WP-P1R finding 12). Public DNS cannot
  serve single-label names, so they need no configuration. `Host` is never used for routing,
  and signed routes ignore it: the signature authenticates the request and does not cover
  `Host`.
- Health shows `status`, `protocol`, `installationState`, `runtimeVersion`, `mode`, `state`
  and, when known, `generation` and the lease's `notAfter`, as the `runtime-health` schema requires. These fields are not secret, and they
  are reachable only from the private network and from allowed host names. Dropping
  `runtimeVersion` from the unauthenticated body would be a protocol change (see "Open protocol
  items").
- Guard evaluation failures are **200** `unavailable` outcomes. These include context from
  another app or environment, an unknown hook or hook version, input that doesn't match the
  hook's schema (`invalid_input`), sandbox failures, and no evaluation slot within the hook
  budget (`timeout`). An empty install set is `allowed`.
- Per hook: `min(100 ms, contract deadlineMs)` in total and 50 ms per guard, at most 8 guards
  (ADR-0006). At most 64 evaluations are in flight, and at most 8 of one tenant (app and
  tenant id from the envelope). A tenant's ninth request waits on that tenant's own gate, not
  in the shared queue, and ends `unavailable` (`timeout`) if its hook budget runs out there, so
  one busy tenant cannot take every evaluation slot from the others. The sandbox's own
  per-tenant admission then queues and runs the admitted jobs.
- Connections (WP-P1R finding 4): at most 256 at once, of which at most 32 may be
  unauthenticated, meaning no request on them has yet passed the signature and nonce checks.
  Every response on an unauthenticated connection (health, 401, 404, the 400s sent before the
  signature is checked) carries `Connection: close`, so only the host's signed connections are
  kept alive. When a new connection would exceed either budget, the oldest unauthenticated
  connection is closed to make room, preferring one with no request in progress. A peer without
  the key can therefore never hold the host's connections. Keep-alive connections serve at most
  1000 requests and are closed after 5 s without a request. The header read timeout (5 s) and
  the body read timeout (5 s) still apply. Under a connection flood a fresh host connection can
  still be pushed out before its first signed request arrives (milliseconds on a private
  link), so the SDK's warm keep-alive connections are what keep guards answering.
- Panels: a feature's panel is returned only if its manifest admits the slot version, the
  installation is granted every permission the slot and each data resource need, and each
  substituted resource input matches the resource's input schema. Otherwise it is withheld and
  logged. At most 16 panels per resolution (by feature id), and only as many as fit in the
  protocol's 512 KiB `slot-resolution` limit. The runtime never calls host resources.
- Phase 2 panels (see "Phase 2 bundles" below) are also withheld when an action a form or
  button triggers is not admitted by `requires.actions` or needs a permission the installation
  lacks, a collection the panel reads or saves is not granted to the installation
  (`collections`, below), or a substituted record id does not match
  `^[A-Za-z0-9_-]{1,64}$` (also when the slot value is missing or `null`). A served panel is
  the protocol's canonical `slot-resolution` panel (`protocol/README.md`, "Slot resolutions"):
  - `data.<key>` is `{"record": {"collection", "id"}}` for a record source, with the id
    substituted from the slot context like a resource input. The SDK reads the record, and a
    missing record binds as `null`.
  - `collections`: the declarations (from the feature's storage) of the collections the tree's
    record sources name, so the SDK validates writes without reading the bundle. All of them
    are granted: a panel using an ungranted one is withheld, never served without it.
  - `forms`: per form id, the `saveRecord` with its id substituted and the `thenAction` name.
  - `actions`: every action the panel may trigger, with the contract version, all granted.

  The three members are omitted when empty, so Phase 1 panels keep exactly the Phase 1 shape.
  The tree itself is served as loaded: bindings, including `form.*` in `thenAction.input`, stay
  for the SDK and the renderer. The runtime stays stateless and never reads or writes records.

- Logs carry the trace id, hook or slot, outcome kind, reason count and timing. They never carry
  request bodies, hook input, slot context or key material.

## Replay protection

Each signed request carries a timestamp and a 128-bit nonce. The runtime accepts a timestamp
within 30 s of its own clock (inclusive) and remembers the nonce until **timestamp + 30 s**, the
last millisecond at which the timestamp is still accepted. After that the timestamp check alone
refuses a replay. A nonce is held for about 30 s on average and 60 s at most.

- **Partitions.** Nonces are counted per key id (at most 200,000 live nonces, the memory bound,
  about 30 MB at worst) and, within a key, per tenant (at most 25,000, about 800 signed
  requests per second for one tenant sustained). The nonce check runs before the body is
  decoded. The tenant comes from a minimal probe of the signed body's `context.appId` and
  `context.tenantId`, and bodies without them share one partition per key. A replay is the same
  signed bytes, so it always meets its original in the same partition. When a partition is full,
  its requests answer 503 `replay_cache_full` until nonces expire, and other tenants and keys
  are unaffected. One tenant's users therefore cannot make every tenant's guards unavailable by
  driving the host's slot route (WP-P1R finding 5). Eight tenants at their limit together still
  fill a key's partition. Hosts should rate-limit the slot route per user, and operators should
  alert on `replay cache full` warnings.
- **Restarts.** A runtime refuses timestamps older than its own start, even within the skew,
  because a previous process may already have accepted them and its nonces are gone. For up to
  30 s after a start, a host whose clock runs behind the runtime's may see some 401s (fail
  closed).
- **Skew.** The protocol fixes ±30 s. `ApiOptions::max_clock_skew` can only tighten it, for
  example to 5 s where both clocks are NTP-disciplined, which cuts nonce retention and memory
  proportionally. The default stays at the protocol's value. Changing the protocol's bound is a
  protocol decision; see "Open protocol items".
- **Multiple replicas (limitation).** Nonces live in each process's memory. Replicas that share
  a key id do not see each other's nonces, so a request captured on the network can be replayed
  to another replica within its 30 s window. Today every signed route is pure (a replay only
  recomputes an answer the attacker already saw), but this must be fixed before any write
  route exists. **Give each replica its own key id and secret**, and have each host instance
  sign only for the replica it calls. A replica then refuses requests made for another
  (`unknown key`). A shared nonce store is the alternative if replicas must share a key.

## Configuration rules

The runtime refuses to start if any of these fails (`Installations::load`):

- `eachform.local.json` is a valid protocol `local-installation-config` (all four validation
  stages): no unknown members or duplicate keys, protocol 1, generation at most 2^53 − 1, valid
  ids, at most 64 features, 1024 installations and 64 grants each, no tenant/feature or grant
  listed twice, every installed feature configured, and relative paths that cannot name `..`,
  `.`, hidden files or absolute paths.
- After symlinks resolve, paths must stay inside the config directory, and bundle files inside
  their bundle. Each file is then opened without following a final symlink and without blocking
  (`O_NOFOLLOW | O_NONBLOCK`). It must be a regular file (checked on the open descriptor, so a
  FIFO or device fails at once instead of hanging the reload), and the descriptor's own path
  (`/proc/self/fd` on Linux) must still be inside the directory. Swapping a path component for a
  symlink between resolving and opening therefore cannot make the runtime read a file outside
  the tree. Files are capped at their document's protocol byte limit before and while they are
  read. Symlinks that stay inside the tree, such as Kubernetes ConfigMap `..data` links, keep
  working.
- The contract is a valid `contract-bundle` for the same app and environment, and every embedded
  schema compiles offline.
- Each `manifest.json` is a valid `feature-manifest` whose `id` is its key. Every `ui`, `logic`,
  `storage` and `tests` file matches its sha256 digest: over the raw bytes, or over the RFC 8785
  canonical form for JSON files. Every `requires` entry names a contract primitive whose version
  is in range. Every requested permission is declared by the contract.
- Guard modules load through the sandbox (shape pre-check and compile-budget probe). UI trees
  are valid protocol `ui-tree` documents whose data resources are in `requires.resources`, and
  the panel built from each one is a valid `slot-resolution` panel: the UI file's name (the
  panel id) is kebab-case and the tree is at most 16 KiB in canonical form.
- Grants are a subset of the manifest's `permissions` and of the contract's permissions.
- Each installation's `collections` (optional, at most 16, distinct) names collections the
  feature's storage declares. Absent or empty grants no collection.

### Phase 2 bundles

Feature storage lives in the host's server SDK (ADR-0011); the runtime only checks the
declarations and tells the SDK what a panel may read, write and trigger. Every document is the
protocol's canonical one (`eachform_protocol`: `feature-storage`, `ui-tree`, `slot-resolution`).
On top of the rules above, the runtime refuses to start or reload when:

- the manifest's `storage` file does not match its digest or is not a valid protocol
  `feature-storage` document (closed record schemas, at most 16 collections, indexes on
  top-level string, integer or boolean properties, required `maxRecordBytes` and
  `maxRecordsPerTenant`);
- a UI tree is not a valid protocol `ui-tree` (Phase 1 and Phase 2 nodes alike: forms, fields,
  lists, buttons and record sources follow the protocol's placement and count rules);
- the tree does not fit its feature's storage by the protocol's `check_tree_storage`: a record
  source or `saveRecord` names a collection the storage does not declare (or the manifest has no
  storage), a saving form's field is not a property of a matching type, a select offers an
  option the property does not allow, or a required property has no field;
- a saving form's text input edits an enumerated (`enum`/`const`) property, or accepts more code
  points than the property's `maxLength` (500 when the input sets none). These two are the
  runtime's own, stricter than `check_tree_storage`;
- an action triggered by a form's `thenAction` or a `button` is not in `requires.actions` or the
  contract, needs a permission the manifest does not request (so no installation could be
  granted it), or its input names a field outside the action's closed input schema or misses a
  required one;
- the panel as it will be served (`LoadedPanel::resolve`, with empty resource inputs and a
  placeholder for bound record ids) is not a valid protocol `slot-resolution` panel. Requests
  build the served panel with the same function, so the runtime never serves a panel the SDK
  would reject.

Whether a particular installation's grants cover an action is decided per request
(`resolve-slot` withholds the panel), like resources in Phase 1. Storage collections are granted
explicitly per installation (ADR-0012; spec §4.5, "a feature cannot authorize itself"):

```json
{
  "tenantId": "tenant-a",
  "feature": "installation-compliance",
  "grants": ["jobs.read", "inspections.write"],
  "collections": ["inspections"]
}
```

A panel whose record sources or `saveRecord` use a collection the installation does not grant is
withheld for that tenant. Declaring a collection in the feature's storage is no longer a grant.
The runtime cannot know the actor, so per-actor record authorization is the host's: the SDK asks
the slot's `records.authorize` hook for every read and write (`packages/server-sdk/README.md`).
The slot's action allowlist (`slot(name, { actions })`) is not in the contract bundle, so the
runtime cannot check it; the SDK does.

`crates/runtime/tests/fixtures/phase2-local` is a static Phase 2 installation (no guard, committed
digests and config pins) that the e2e tests run the binary against.

On reload, generations only move forward (spec §10; WP-P1R finding 13). A configuration whose
`generation` is lower than the highest one this process has activated is refused, and so is a
configuration with that same generation but different content. Content is the canonical JSON of
the config, the contract and every manifest, and the manifests' digests bind the other bundle
files, so reformatting does not count as a change. A refused reload keeps the current state (an
older configuration is not an error in the active one), logs an error and leaves health
reporting the active generation. Raise the generation with every change, including rollbacks: a
rollback is a new, higher generation that points at the older bundles. The runtime does not
persist the highest generation, so after a restart it starts from whatever the file says
(managed mode persists it; see "Cache directory").

Digests bind bundle files to their `manifest.json`, but whoever can write a bundle directory can
rewrite the manifest and its digests together. The config therefore pins the contract and each
manifest by digest: an optional `contractDigest` next to `contract` and an optional
`manifestDigest` per feature source, protocol digests over the file's RFC 8785 canonical form
(so reformatting a file keeps its pin). The runtime refuses a configuration whose contract or
manifest does not match its pin, at start and on reload (a failed reload leaves the installation
state unknown, so every tenant fails closed). Set both pins wherever the config writer is not the
bundle writer; once they are set, a swapped manifest, or a swapped bundle file re-pinned in it,
is refused.

## Open protocol items

Runtime-side fixes for the WP-P1R boundary review (H4b) that touch the protocol. The start-up
floor, nonce retention, `421 host_not_allowed` and `Connection: close` rules are now in
`protocol/README.md` (P2-P), and the config's digest pins are enforced (above). Still open:

- **Clock skew.** ±30 s is fixed by `eachform_protocol::signing::MAX_CLOCK_SKEW_MS`. A smaller
  bound, for example ±5 s with NTP, would give six times the replay-cache capacity. The runtime
  can already tighten it locally (`max_clock_skew`).
