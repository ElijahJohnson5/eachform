# Runtime sidecar

`adaptive-runtime` (`crates/runtime`) is the customer-adjacent sidecar (ADR-0003). In Phase 1 it
serves the private API specified in `protocol/README.md` ("Runtime private API") and reads its
installations from a local `local-installation-config` file. Request and response bodies are the
protocol's documents (`crates/protocol`), and requests are signed with
`adaptive_protocol::signing`. Only the host backend may call it. It has no public
endpoint, and the browser never talks to it.

## Run it

With compose (from the repository root):

```sh
export ADAPTIVE_RUNTIME_KEYS="local:$(openssl rand -hex 32)"   # or put it in .env
docker compose -f infra/compose.yml -f infra/compose.runtime.yml up -d --wait runtime
curl -s http://127.0.0.1:7171/v1/health
```

`infra/compose.runtime.yml` builds `infra/runtime/Dockerfile` and mounts
`${ADAPTIVE_RUNTIME_CONFIG_DIR:-./runtime/example}` read-only at `/etc/adaptive`. The example is
a UI-only bundle that lets the container start with a known state. Point
`ADAPTIVE_RUNTIME_CONFIG_DIR` (relative to `infra/`, or absolute) at a directory holding a real
`adaptive.local.json` and its bundles. The host backend uses the same key id and secret to sign
its requests.

Without Docker:

```sh
cargo build -p adaptive-runtime
ADAPTIVE_RUNTIME_KEYS=local:<64 hex> target/debug/adaptive-runtime serve --config path/to/adaptive.local.json
```

| Variable                         | Default                                      | Meaning                                                                                |
| -------------------------------- | -------------------------------------------- | -------------------------------------------------------------------------------------- |
| `ADAPTIVE_RUNTIME_KEYS`          | (required)                                   | `id:hexsecret[,id:hexsecret]`; id `^[a-z0-9-]{1,32}$`, lowercase hex secret ≥ 32 bytes |
| `ADAPTIVE_LOCAL_CONFIG`          | (image: `/etc/adaptive/adaptive.local.json`) | Config file when `--config` is not given                                               |
| `ADAPTIVE_RUNTIME_LISTEN`        | `127.0.0.1:7171` (image: `0.0.0.0:7171`)     | Listen address when `--listen` is not given                                            |
| `ADAPTIVE_RUNTIME_LOG`           | `info`                                       | `error`, `warn`, `info`, `debug` or `trace`                                            |
| `ADAPTIVE_RUNTIME_LOG_FORMAT`    | `text` (image: `json`)                       | Structured logs on stderr                                                              |
| `ADAPTIVE_RUNTIME_ALLOWED_HOSTS` | (none)                                       | Extra host names (comma-separated, no ports) that `GET /v1/health` accepts in `Host`   |

Signals: `SIGTERM`/`SIGINT` stop accepting and drain in-flight requests (10 s grace). `SIGHUP`
reloads the configuration. If the reload fails, or does not finish within 60 s (a watchdog, for
example against a stalled filesystem), the installation state becomes `unknown` and guard and
slot requests answer 503 until a reload succeeds. A reload that finishes after its watchdog is
discarded, and later SIGHUPs are not queued behind it. There is no fallback to "nothing
installed" (spec §10).

## Image

- Multi-stage: `rust:1.100.1-slim-trixie` builds `cargo build --release --locked -p adaptive-runtime`,
  and the result runs on `gcr.io/distroless/cc-debian13:nonroot` (glibc and libgcc only, no
  shell). Both are pinned by digest.
- It runs as UID 65532. The compose service also sets `read_only`, `cap_drop: [ALL]` and
  `no-new-privileges`, and limits pids and memory.
- `/usr/local/bin/adaptive-runtime` is the server, the health check (`adaptive-runtime
  healthcheck`) and the sandbox's compile-budget probe (`__compile-probe`). The runtime starts
  that probe as a resource-limited child of its own executable, so the binary must keep its path
  and name.
- Inside the container the API listens on `0.0.0.0:7171` so services on the compose network can
  reach `http://runtime:7171`. Compose publishes it on `127.0.0.1` only, for a host backend
  running outside compose. Never publish it on a public interface.

## API

| Route                     | Auth   | 200 body             | Other statuses     |
| ------------------------- | ------ | -------------------- | ------------------ |
| `GET /v1/health`          | none   | `runtime-health`     | 405, 421           |
| `POST /v1/evaluate-guard` | signed | `evaluation-outcome` | 400, 401, 405, 503 |
| `POST /v1/resolve-slot`   | signed | `slot-resolution`    | 400, 401, 405, 503 |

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
- **503:** the installation state is unknown, or the nonce cache partition of the request's
  tenant or key id is full of live nonces (fail closed, nothing is evicted).
- **Response MAC:** every response to a request whose signature verified (200, the 400s found
  after verification, 503) carries `x-adaptive-key-id` and `x-adaptive-response-signature`, an
  HMAC-SHA256 under a key derived from the request's secret (`protocol/README.md`, "Signed
  responses"). The SDK rejects a 200 without a valid one. 401s, the 400s sent before the
  signature is checked, 404, 405 and health never carry it, so health is advisory only.
- **421 `{"error": "host_not_allowed"}`:** health requested with a `Host` (or absolute-form
  target) that is not an IP literal, `localhost` or `*.localhost`, a single-label name such as
  the compose service name `runtime`, or a name in `ADAPTIVE_RUNTIME_ALLOWED_HOSTS` (for example
  a Kubernetes service FQDN), or without a `Host`. This stops a web page that rebinds its own
  DNS name to the runtime's address from reading health (WP-P1R finding 12). Public DNS cannot
  serve single-label names, so they need no configuration. `Host` is never used for routing,
  and signed routes ignore it: the signature authenticates the request and does not cover
  `Host`.
- Health shows `status`, `protocol`, `installationState`, `runtimeVersion` and, when known,
  `generation`, as the `runtime-health` schema requires. These fields are not secret, and they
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
- Phase 2 panels (see "Phase 2 bundles" below) are also withheld when a record source's or
  `saveRecord`'s collection is not granted, a substituted record id does not match
  `^[A-Za-z0-9_-]{1,64}$`, or an action a form or button triggers is not admitted by
  `requires.actions` or needs a permission the installation lacks. A served Phase 2 panel
  adds three members, each omitted when empty, so Phase 1 panels keep exactly the Phase 1
  shape:
  - `data.<key>` is `{"record": {"collection", "id"}}` for a record source, with the id
    substituted from the slot context like a resource input. The SDK reads the record, and a
    missing record binds as `null`.
  - `collections`: the declarations (from the feature's storage) of every collection the panel
    reads or writes, so the SDK validates records without reading the bundle.
  - `forms`: per form id, the `saveRecord` with its id substituted and the `thenAction` name.
  - `actions`: every action the panel may trigger, with the contract version, all granted.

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

- `adaptive.local.json` is a valid protocol `local-installation-config` (all four validation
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

### Phase 2 bundles

Feature storage lives in the host's server SDK (ADR-0011); the runtime only checks the
declarations and tells the SDK what a panel may read, write and trigger. Until P2-P makes the
documents canonical, the runtime reads them with its own draft types and schemas
(`crates/runtime/src/drafts/`, from `docs/plans/phase2-shared-contracts.md`). On top of the rules
above, the runtime refuses to start or reload when:

- the manifest's `storage` file does not match its digest or is not a valid `feature-storage`
  document: at most 16 collections named `^[a-z][a-zA-Z0-9]{0,31}$`, each with a version ≥ 1, a
  record schema that is an object schema with `additionalProperties: false` and compiles
  offline, `required` entries that are declared properties, at most 4 indexes on top-level
  string, integer or boolean properties, and `maxRecordBytes` ≤ 64 KiB;
- a UI tree that uses a Phase 2 construct (a record data source, or a `form`, `checkbox`,
  `input`, `select`, `list` or `button` node) breaks the draft tree rules: at most 4 record
  sources and 4 forms, form ids unique, at most 32 fields per form with unique names, fields
  only inside forms and never inside lists, no nested forms, no forms in lists, no buttons in
  forms, `item.*` bindings only inside a list item, and `form.<name>` only in a form's
  `thenAction.input` and naming one of its fields. Trees without Phase 2 constructs are checked
  by the protocol's `ui-tree` rules exactly as in Phase 1;
- a record source or `saveRecord` names a collection the feature's storage does not declare
  (or the manifest has no storage);
- a form's fields do not fit the collection it saves to: every field must be a record property
  of a matching `type` (checkbox: `boolean`; text input: `string`, not an enumeration, and no
  longer than the property's `maxLength`; number input: `number` or `integer`; select: `string`
  with every option in the property's `enum`), and every required property needs a field;
- an action triggered by a form's `thenAction` or a `button` is not in `requires.actions` or the
  contract, needs a permission the manifest does not request (so no installation could be
  granted it), or its input names a field outside the action's closed input schema or misses a
  required one.

Whether a particular installation's grants cover an action is decided per request
(`resolve-slot` withholds the panel), like resources in Phase 1. The local config has no field
for collection grants yet, so an installation is granted the collections its feature's storage
declares (`Installation::collection_granted` is the one place to change when explicit grants
arrive). The slot's action allowlist (`slot(name, { actions })`) is not in the contract
bundle yet, so the runtime cannot check it; the SDK does.

On reload, generations only move forward (spec §10; WP-P1R finding 13). A configuration whose
`generation` is lower than the highest one this process has activated is refused, and so is a
configuration with that same generation but different content. Content is the canonical JSON of
the config, the contract and every manifest, and the manifests' digests bind the other bundle
files, so reformatting does not count as a change. A refused reload keeps the current state (an
older configuration is not an error in the active one), logs an error and leaves health
reporting the active generation. Raise the generation with every change, including rollbacks: a
rollback is a new, higher generation that points at the older bundles. The runtime does not
persist the highest generation, so after a restart it starts from whatever the file says
(persisting the last acknowledged state arrives with signed snapshots, Phase 3).

Digests bind bundle files to their `manifest.json`, but whoever can write a bundle directory can
rewrite the manifest and its digests together. Digests therefore detect corruption, not
tampering, until the config can pin each manifest and the contract by digest (see "Open protocol
items").

## Open protocol items

Runtime-side fixes for the WP-P1R boundary review (H4b) that touch the protocol are recorded here
for the protocol owner. The runtime keeps to the current protocol until they are decided.

- **Clock skew.** ±30 s is fixed by `adaptive_protocol::signing::MAX_CLOCK_SKEW_MS`. A smaller
  bound, for example ±5 s with NTP, would give six times the replay-cache capacity. The runtime
  can already tighten it locally (`max_clock_skew`).
- **Start-up floor.** The runtime now refuses timestamps older than its own start (finding 6).
  `protocol/README.md` step 3 should say so.
- **Nonce retention.** Step 5 of `protocol/README.md` says "not seen in the last 60 s". The
  runtime now remembers a nonce until `timestamp + skew`, which is equivalent for every request
  the timestamp check accepts, and partitions the cache by key id and tenant.
- **Digest pinning in `local-installation-config` (finding 13).** The schema allows only
  `bundle` in a feature source and no contract digest (`additionalProperties: false`), so the
  config cannot pin `manifest.json` or the contract yet. Proposed: an optional
  `manifestDigest` in `LocalFeatureSource` and an optional `contractDigest` next to
  `contract`, both protocol `digest` values over the file's canonical JSON. The runtime would
  refuse a mismatch. Once they are required, a bundle writer who is not the config writer can
  no longer swap a manifest.
- **Health (finding 12).** The runtime now answers 421 `host_not_allowed` on health for
  unexpected `Host` names (DNS rebinding). `protocol/README.md` lists `404` and `405` as the
  errors sent before authentication; it should add `421` `host_not_allowed` (unauthenticated,
  so never MACed). It could also say that responses on a connection without a verified request
  carry `Connection: close` (finding 4). The `runtime-health` schema requires `runtimeVersion` and,
  when the state is known, `generation`. If the owner wants the unauthenticated body to reveal
  less, make `runtimeVersion` optional (or move it behind a signed request) in the schema; the
  runtime then stops sending it.
