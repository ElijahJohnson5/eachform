# WP-P1R: host ↔ runtime boundary review

Independent, adversarial review of the boundary between the host server SDK (`@adaptive/server`)
and the runtime sidecar's private API. Reviewed revision: `main` at `ebbfde6` ("test(runtime): stop
three sandbox tests racing the wall clock under load"). Conclusions come from the code and from
attacks run against it. Comments, READMEs and the threat model were read as requirements, not as
evidence.

**Summary.** Request authentication, HTTP parsing, canonicalization, tenant selection and the SDK's
fail-closed handling all held up. No request-side bypass, smuggling, path confusion or cross-tenant
read was found, and no runtime failure mode produced `allowed`. The serious problem is the
direction nobody signs. **Runtime responses are not authenticated.** Anything that can answer on
the runtime's address without knowing the key can make `evaluateGuard` report `allowed`. That
includes a local process that binds the port first, a DNS or hosts entry, an HTTP proxy or a peer
on the compose network. The same attacker can make the slot route run any registered host
resource, because the SDK has no view of installations or grants of its own. The other findings
are availability problems with a cross-tenant blast radius, and smaller replay and config-loading
issues.

**Recommendation on response authentication:** add a symmetric response MAC before the Phase 1
gate: HMAC-SHA256 under a response key derived from the existing shared secret (HKDF-SHA256), over a
`v1` string that binds the key id, status, request nonce, request body hash and response body hash
(§5). The SDK verifies it in constant time before trusting any outcome. This follows the project
constraint of no RSA or elliptic-curve cryptography in its own protocols, so TLS and mTLS are not
the recommendation; they remain optional defense in depth where a deployment already needs them. If
the private link needs confidentiality, use a pre-shared-key AEAD mode (ChaCha20-Poly1305 or
AES-256-GCM), not TLS. Keep loopback binding and Unix sockets as non-cryptographic layers.

## 1. Scope

| Area          | Files                                                                                                                                                                                                       |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host SDK      | `packages/server-sdk/src/` (`runtime-client.ts`, `guard.ts`, `slot-handler.ts`, `browser-slot-request.ts`, `signing.ts`, `streams.ts`, `context.ts`, `server.ts`, `schema.ts`, `logger.ts`)                 |
| Runtime API   | `crates/runtime/src/api/` (`mod.rs`, `server.rs`, `handlers.rs`, `auth.rs`, `replay.rs`), `crates/runtime/src/main.rs` (signals, reload)                                                                    |
| Installations | `crates/runtime/src/installations/` (`mod.rs`, `semver.rs`)                                                                                                                                                 |
| Protocol      | `crates/protocol/src/signing.rs`, `packages/protocol/src/signing.ts`, schemas (`evaluation-outcome`, `slot-resolution`, `ui-tree`, `local-installation-config`), `protocol/README.md`                       |
| Deployment    | `infra/runtime/Dockerfile`, `infra/runtime/README.md`, `infra/compose.runtime.yml`                                                                                                                          |
| Requirements  | spec §4.3, §4.5, §8, §10, §11; `docs/threat-model.md` (TB2, T-D1, T-D2, T-D12, T-D15, T-D16, C10, C16, C18); ADR-0006                                                                                       |
| Out of scope  | The `apps/reference-field-service` integration (P1-E, other branch), the React renderer, sandbox internals (covered by WP-B-R, `docs/phase0/sandbox-review.md`), hyper internals beyond black-box behaviour |

## 2. Method

- Read every file in scope and listed what crosses the boundary in each direction. Host → runtime:
  four signed headers, method, raw path and raw body. Runtime → host: status and body, with no
  authentication. Browser → host: CSRF header, `Origin`, `Sec-Fetch-Site`, `Content-Type` and the
  body. Disk → runtime: config, contract, manifests and bundle files.
- Attacked the runtime over raw TCP with the existing test harness (`crates/runtime/tests/support`).
  Tried: requests hidden in bodies the runtime refuses early, CL+TE, conflicting `Content-Length`,
  chunked bodies around the 64 KiB cap, absolute-form targets, ten non-canonical spellings of a
  route signed as sent, a lower-case method, unauthenticated keep-alive connection holding, nonce
  cache flooding from another tenant, replay across instances, the replay window edge, near-miss
  tenant ids, slot-context spoofing and type confusion, a tenant flooding with a slow guard (the
  hostile test guest in `loop` mode), and a FIFO in the config tree.
- Attacked the SDK with a fake runtime that knows no key, and with an on-path relay in front of a
  genuine, signature-verifying runtime. Also tried forged slot resolutions, raw-TCP partial and
  stalled 200 responses, a chunked body without its terminator, stale `allowed` outcomes, DNS
  rebinding against the default origin check, and slot-name probing without a session.
- Re-read the existing tests (`runtime_api.rs`, `guard.test.ts`, `slot-handler.test.ts`) so as not
  to duplicate them. Several properties below are held by those tests, and are cited as such.

Proofs of concept, following the WP-B-R convention:

- `crates/runtime/tests/review_boundary_{http,replay,tenancy}.rs`: `#[ignore = "WP-P1R finding N:
  …"]` tests **assert the required property, so they currently fail**. Run them with
  `cargo nextest run -p adaptive-runtime --test review_boundary_http --test review_boundary_replay
  --test review_boundary_tenancy --run-ignored only` (after `mise run guests:build`). The other
  tests in those files are attacks that failed, and they run in `mise run check`.
- `packages/server-sdk/src/review-boundary.test.ts`: `it.skip('WP-P1R finding N: …')`, same
  convention (switch to `it` to reproduce). The enabled tests run in `mise run check`.

All 11 PoCs were run on the review machine and fail as described. The quoted failure output below
comes from those runs.

## 3. Findings

Severity is the impact when the stated precondition holds. **Demonstrated** means a PoC on this
branch reproduces it. **Theoretical** means the finding is derived from the code only.

| ID  | Severity | Affected code                                                                                                                                    | Attack (precondition)                                                                                                                                                                                  | Impact                                                                                                                                                                                                                   | PoC                                                                                       | Status                                  | Suggested fix (details below)                                                                                                                |
| --- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | High     | `packages/server-sdk/src/runtime-client.ts:139-167`, `guard.ts:150-181`, `slot-handler.ts:410-434`; `crates/runtime/src/api/handlers.rs:604-618` | Answer HTTP on the runtime's address without the key: bind `127.0.0.1:7171` first, DNS/hosts entry, `NODE_USE_ENV_PROXY`/global dispatcher proxy, on-path peer                                         | `evaluateGuard` returns `allowed` for any input, including by rewriting the genuine runtime's denial; forged slot resolutions (→ finding 2)                                                                              | `review-boundary.test.ts` finding 1 (two tests)                                           | Demonstrated                            | Symmetric response MAC (HMAC-SHA256, HKDF-derived key) bound to the request nonce and both body hashes (§5); opt-in for non-loopback `http:` |
| 2   | Medium   | `packages/server-sdk/src/slot-handler.ts:290-347` (`resolvePanel`), `:443`                                                                       | Finding 1, or a compromised runtime (sandbox escape), returns a panel for any feature naming any registered resource with chosen inputs                                                                | Host resources run for features that are not installed or granted (vendor policy × installation scopes is bypassed; only the per-actor `authorize` remains); spec §8 says the host validates installation and capability | `review-boundary.test.ts` finding 2                                                       | Demonstrated                            | Finding 1's MAC closes the network vector; for defense in depth, an SDK-side installation/grant check (see below)                            |
| 3   | Medium   | `crates/runtime/src/api/handlers.rs:260-279` (global permit before sandbox admission), `api/mod.rs:84`                                           | One tenant (or its users) keeps many evaluations in flight with a slow guard (≤ 50 ms is within contract)                                                                                              | Every other tenant's guard, even one with nothing installed, is `unavailable`/`timeout`; the sandbox's per-tenant fairness (WP-B-R finding 4 fix) never applies                                                          | `review_boundary_tenancy::one_tenant_cannot_starve_other_tenants_guards`                  | Demonstrated                            | Per-tenant in-flight cap at the API layer, or no API permit held while queued in the sandbox                                                 |
| 4   | Medium   | `crates/runtime/src/api/server.rs:45-76`, `api/mod.rs:83`                                                                                        | Any peer that can connect (local process, compose neighbour, DNS-rebinding browser tab on a dev machine) holds `max_connections` (256) with keep-alive health polls or slow headers                    | Signed requests sit in the backlog; every guard fails closed (`timeout`) for every tenant, for as long as the attacker keeps polling; no key needed                                                                      | `review_boundary_http::unauthenticated_clients_cannot_starve_signed_requests`             | Demonstrated                            | Separate (small) budget for unauthenticated traffic, keep-alive idle timeout and per-connection request cap, per-peer limits                 |
| 5   | Medium   | `crates/runtime/src/api/replay.rs:17,59-75`, `handlers.rs:122-141`                                                                               | Any signed-in user of any tenant drives the host's slot route at ~1,700 req/s (each browser request is one signed runtime request), or legitimate peak traffic                                         | The single global nonce cache (100k / 60 s) fills and the runtime answers 503 to **every** tenant's guards for up to 60 s                                                                                                | `review_boundary_replay::one_tenants_traffic_cannot_exhaust_replay_protection_for_others` | Demonstrated                            | Expire by request timestamp, size per key and rate, shorter skew; host-side per-user rate limit on the slot route                            |
| 6   | Low      | `crates/runtime/src/api/replay.rs` (process memory only), `api/mod.rs:154`                                                                       | Replay a captured request (on-path) to another replica sharing the key, or within 30 s after a restart                                                                                                 | Accepted again. Today every signed route is pure, so the attacker gains only what they already saw; becomes an integrity issue for planned `write-record` (spec §8)                                                      | `review_boundary_replay::a_captured_request_is_not_accepted_by_a_second_runtime_instance` | Demonstrated                            | Reject timestamps older than process start; per-replica key ids or a shared nonce store before any write route                               |
| 7   | Low      | `crates/runtime/src/api/replay.rs:59`, `crates/protocol/src/signing.rs:183-185`                                                                  | Replay at exactly `first_seen + 60 000` ms a request stamped `+30 000` ms                                                                                                                              | Accepted (1 ms window): retention ends at `expiry ≤ now` while freshness is inclusive                                                                                                                                    | `review_boundary_replay::a_replay_at_the_window_edge_is_rejected`                         | Demonstrated                            | Expire on `expiry < now`, or set expiry to `timestamp + skew + 1`                                                                            |
| 8   | Low      | `crates/runtime/src/installations/mod.rs:519-553` (`resolve_inside` → `read_capped`), `crates/runtime/src/main.rs:244-248`                       | Write access to the config tree (precondition: a less trusted writer than the operator, e.g. a bundle drop directory): a FIFO, or swapping a component for a symlink between `canonicalize` and `open` | FIFO: reload blocks forever, health keeps reporting the old generation as `known`, later SIGHUPs queue behind it. Symlink race: a file outside the tree is read                                                          | `review_boundary_tenancy::a_special_file_in_the_config_tree_fails_the_reload_promptly`    | Demonstrated (FIFO), theoretical (race) | Open with `O_NOFOLLOW` and `O_NONBLOCK`, `fstat` the descriptor (or `openat2(RESOLVE_BENEATH)`/cap-std); reload watchdog                     |
| 9   | Low      | `packages/server-sdk/src/slot-handler.ts:133-155` (default expected origin from `request.url`)                                                   | DNS rebinding: `evil.test` rebinds to the app; the browser sends `Origin`/`Host: evil.test`, frameworks build `request.url` from `Host`                                                                | Passes the same-origin check when `allowedOrigins` is unset. Useful only where the session is not cookie-bound to the real origin (IP/mTLS/header auth, dev setups)                                                      | `review-boundary.test.ts` finding 9                                                       | Demonstrated                            | Require `allowedOrigins` (or fail closed) in production; never derive it from `Host`                                                         |
| 10  | Low      | `packages/server-sdk/src/slot-handler.ts:372-386`                                                                                                | Without a session, POST `{slot}` names                                                                                                                                                                 | 404 `unknown_slot` vs 401 tells registered slot names (integration surface) to anonymous callers                                                                                                                         | `review-boundary.test.ts` finding 10                                                      | Demonstrated                            | Resolve the context before the slot lookup                                                                                                   |
| 11  | Low      | `packages/server-sdk/src/slot-handler.ts:316-321`, `:443`                                                                                        | A signed-in user repeats slot requests on a page whose slot has many installed panels                                                                                                                  | Up to 16 panels × 8 data keys = 128 concurrent host resource calls per browser request, each with its own 2 s budget; no per-request or per-user concurrency cap                                                         | —                                                                                         | Theoretical                             | Cap concurrent resource calls per request; one overall deadline                                                                              |
| 12  | Info     | `crates/runtime/src/api/handlers.rs:167-183`, `infra/runtime/Dockerfile:40`                                                                      | Unauthenticated `GET /v1/health`, also via DNS rebinding (the runtime ignores `Host`)                                                                                                                  | Discloses `runtimeVersion` and `generation`; rebinding also gives a browser tab a lever for finding 4                                                                                                                    | —                                                                                         | Theoretical                             | Check `Host`; drop `runtimeVersion` from the unauthenticated body                                                                            |
| 13  | Info     | `protocol/schemas/local-installation-config.schema.json` (`featureSource`), `installations/mod.rs:132-200`                                       | Anyone who can write a bundle directory rewrites its `manifest.json` and digests together; any reload may lower `generation`                                                                           | Digests bind files to a manifest the same writer controls, so they detect corruption, not tampering; generation is not monotonic (spec §10)                                                                              | —                                                                                         | Theoretical                             | Pin `manifest.json` and the contract by digest in the config; refuse a lower generation on reload                                            |
| 14  | Info     | `protocol/README.md:211,214,217`                                                                                                                 | —                                                                                                                                                                                                      | Doc drift: 400/503 bodies are `{"error": code}`, not empty; unknown installation state is 503, not a 200 `unavailable`. Both behaviours fail closed                                                                      | `runtime_api.rs` (existing)                                                               | Demonstrated                            | Align the README with the runtime (`infra/runtime/README.md` is already right)                                                               |

### Finding 1: runtime responses are not authenticated (High)

The request signature covers method, path, timestamp, nonce and body. Nothing covers the response.
The SDK accepts any 200 whose body is a schema-valid `evaluation-outcome` with the request's
`traceId` (`guard.ts:170`). That `traceId` is in the plaintext request body, so an attacker who can
answer sees it. A local process (unprivileged: 7171 is not a privileged port) can bind
`127.0.0.1:7171` first. It can do this at boot, while the runtime drains on SIGTERM (up to 10 s),
or after a crash. Under compose, publishing the port then fails and the container does not start,
while the host keeps talking to the squatter (theoretical; not run here).

Other vectors:

- **Name resolution.** The SDK URL names a host (`http://runtime:7171`), so a DNS or hosts entry
  redirects it.
- **Proxies.** Node's `fetch` honours `HTTP_PROXY` when `NODE_USE_ENV_PROXY=1` is set, and any
  global undici dispatcher the host installs. With either, a proxy is on path.
- **Compose neighbours.** Docker grants `NET_RAW` to other containers by default, so a
  compromised neighbour on the bridge network can ARP-spoof. The runtime itself drops all
  capabilities, but its neighbours may not.

Demonstrated:

- `WP-P1R finding 1: a responder without the key cannot make evaluateGuard report allowed`: the
  reference guard denies this input, yet the decision is `expected true to be false`.
- `… an on-path relay cannot turn the genuine runtime's denial into allowed`: the relay forwards
  the signed request unchanged, the genuine runtime verifies it and answers `denied`, and the relay
  rewrites the answer to `allowed`. The runtime's logs then say "denied" for an operation the host
  carried out, so the audit trail (T-D6) is wrong as well.

Plain HTTP also exposes guard inputs, which hold tenant business data, and actor ids to the same
attacker. Signing gives integrity of requests only.

### Finding 2: the slot route trusts the runtime for installations and grants (Medium)

`resolvePanel` checks only that each named resource is registered (`slot-handler.ts:311`), then
calls `authorize` and `resolve`. The SDK cannot check that the feature is installed for the tenant,
or that the installation was granted the resource's permissions, because it never learns
installations or grants. The runtime is the only enforcement point of the grant intersection
(spec §4.5, §11), and its answer is unauthenticated (finding 1). The PoC's forged resolution names
`rogue-feature`, which is not installed, and uses `customers.export`, which no installation is
granted. The SDK served the panel with the export data. The host's per-actor `authorize` still runs
with the trusted tenant and actor (enabled test: "even a forged resolution cannot change the tenant
or actor"), so this is a feature-capability bypass, not a host authorization bypass.

Fix: the response MAC removes the network vector. A compromised runtime (sandbox escape, WP-B-R)
could still steer resources, so also give the SDK an installation view. One option is a
host-provided `authorizeFeature({ tenantId, feature, resource })` hook, with a default deny when the
host configures grants. Another is, in Phase 3, having the SDK verify the signed installation
snapshot itself, so grants are enforced at both ends.

### Finding 3: one tenant starves every tenant's guards (Medium)

`evaluate` acquires one of `max_inflight_evaluations` global permits, then calls
`spawn_blocking(evaluate_hook)`. Inside, the sandbox's fair admission queues a tenant's jobs beyond
`per_tenant`, and the API permit stays held while the job waits. A tenant whose guard legitimately
takes 50 ms keeps 64 requests in flight (about 640 req/s; one active user base can do that) and
holds every permit. Other tenants wait on the semaphore and get `unavailable`/`timeout` ("no
evaluation slot within the hook budget"), even tenants with no guard installed at all.

In the PoC, the sandbox admits at most one of tenant A's jobs (`max_concurrent_per_tenant:
Some(1)`), tenant A sends 6 `loop` evaluations against 2 permits, and tenant B, with nothing
installed, gets `{"outcome":"unavailable","unavailable":{"kind":"timeout"}}`.

Fix: cap in-flight evaluations per tenant at the API layer, below the global permit count. The
tenant is known after decoding. Shed the excess for that tenant only. Alternatively, make sandbox
admission asynchronous so that no permit or blocking thread is held while a job is queued.

### Finding 4: unauthenticated clients exhaust connections (Medium)

`serve` takes a connection permit before `accept` and holds it for the connection's lifetime. The
header read timeout (5 s) restarts with every request, and the unauthenticated health route makes a
cheap request, so four tasks polling `/v1/health` on keep-alive every 200 ms hold
`max_connections: 4` indefinitely. The signed request was not answered within 1.5 s ("`Elapsed`").
In production 256 polling connections are enough, and no key is needed. A slow body against a
signed route needs only a public key id, holds a slot for 5 s, and costs the runtime a read and a
hash.

Fix:

- Reserve most of `max_connections` for connections that have sent a valid signature, or rate-limit
  unauthenticated requests per peer.
- Bound requests per connection and idle keep-alive time separately from the header timeout.
- Consider answering health with `Connection: close`.

### Finding 5: global nonce cache (Medium)

The nonce check runs before the tenant is known, so the cache is global. It holds 100k entries for
60 s each, which allows about 1,667 signed requests per second sustained. Each browser slot request
is one signed request, so any signed-in user of any tenant can fill the cache through the host's
own route. Fail-closed 503 is the right local behaviour, but every tenant's guards become
unavailable for up to a minute.

Fixes, combined:

- Expire entries at `timestamp + skew` instead of `first_seen + 60 s`. The average lifetime halves,
  and finding 7 is fixed too.
- Shrink the skew (±5 s with NTP gives 6× the capacity).
- Size the cache per key id from expected peak traffic, and store 16-byte nonces instead of
  `String` pairs.
- Rate-limit per user on the slot route in the SDK or host.
- Alert on cache occupancy.

### Finding 6: replay across instances and restarts (Low)

Nonces live only in process memory. A request captured on path is accepted again by a fresh
process, whether that is a replica sharing the key or the same runtime after a restart, within ±30
s. The PoC got `denied` (a 200) back from the second instance.

Impact is low today because `evaluate-guard` and `resolve-slot` are pure, so a replay only
recomputes an answer the attacker already saw. It becomes integrity-relevant the moment
`write-record` (spec §8) exists.

Cheap fix: reject requests whose timestamp is older than the process start. Before any write
route, add per-replica key ids or a shared nonce store, and idempotency keys for writes.

### Finding 7: replay window edge (Low)

`is_timestamp_fresh` is inclusive (`|ts − now| ≤ 30 000`), but `check_and_insert` drops entries
with `expiry ≤ now`. For a request stamped +30 000 ms and first seen at `t`, the entry expires at
`t + 60 000`. At that millisecond the timestamp is still fresh, and the PoC gets `NonceCheck::Fresh`
on the replay. The window is one millisecond wide, but it breaks the documented invariant. Fix:
drop on `expiry < now`, or derive the expiry from the timestamp (finding 5).

### Finding 8: config file opening (Low)

`resolve_inside` canonicalizes and checks containment, then `read_capped` opens the path again,
following symlinks, and only then checks `is_file()`. A FIFO blocks `open` forever. In the PoC the
reload was still blocked after 3 s, and health meanwhile reported
`{"generation":7,"installationState":"known",…}`. In the binary, the SIGHUP loop awaits that reload,
so later SIGHUPs also do nothing. Replacing a directory component with a symlink between
`canonicalize` and `open` reads outside the tree. Digests catch this for pinned files, but not for
`manifest.json` or the contract (see finding 13).

The precondition is write access to the config tree, which the threat model gives to the host
operator (R5). This matters once bundles are dropped in by a less trusted process.

Fix:

- Open with `O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC`, `fstat` the descriptor and require a regular
  file, then read. Or walk the tree with `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS)` or
  `cap-std`.
- Add a reload watchdog that marks the state unknown, or at least reports `reloading`, after N
  seconds.

### Findings 9–14

These are in the table. Finding 9 needs a session that is not cookie-bound to the real origin, or a
misconfigured cookie domain. Finding 11 is bounded by what the operator installed. Finding 12 matters
mostly on developer machines, where `127.0.0.1:7171` is reachable from a browser tab. Finding 13 is
expected for Phase 1's local file; signed snapshots (Phase 3) replace it, but the config could pin
digests now.

**Status after the fixes (2026-12-02).** The rows above record what the review found.

- **Fixed in H4a** (`0b00a54`, host follow-up `172c1df`): 1, 2, 9, 10, 11, 14. A symmetric response
  MAC on every post-verification response (ADR-0010), a host-side slot resource allowlist, explicit
  allowed origins, authentication before slot lookup, caps on resource calls, corrected README.
- **Fixed in H4b** (`f2db14e`): 3, 4, 5, 6, 7, 8, 12, 13. Per-tenant admission before the global
  permit, a separate budget for unauthenticated connections, nonces kept until timestamp plus skew
  and partitioned by key and tenant, a start-time floor, symlink-safe file opening with a reload
  watchdog, Host checks on health, and forward-only generations.
- **Residual and protocol follow-ups:**
  - Replicas sharing a key can replay to each other within the window; use one key id per replica.
  - Many saturating tenants can still fill the global limits; the queue is bounded rather than
    starved.
  - Digest pinning in `local-installation-config` and documenting the 421 and start floor need
    protocol changes (`infra/runtime/README.md`, "Open protocol items").

Every PoC for a fixed finding now runs as a regression test in `mise run check`.

## 4. Properties that held

| Property                                                                                                         | How it was attacked                                                                                                                                                                                                                                                                                         | Evidence                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Only correctly signed, fresh, first-seen requests reach a handler; failures are a uniform 401 with an empty body | Wrong secret, unknown key, ±31 s, tampered body/path/method, trailing slash, upper-case nonce, `v2=`, `.0` timestamp, repeated/missing headers                                                                                                                                                              | `runtime_api.rs::authentication_failures_are_401_with_an_empty_body` (existing)                                                   |
| Routing and signing use the raw path; no normalization gap                                                       | Ten non-canonical spellings (`//`, `/./`, `/../`, `%2D`, `%65`, case, trailing `/`, `;x`) each **validly signed as sent**: all 404, never evaluated. Absolute-form target addresses the same path; lower-case `post` is 405                                                                                 | `review_boundary_http::only_the_canonical_route_spelling_is_evaluated`                                                            |
| No request smuggling or desync on the hyper server                                                               | Request hidden in a body refused early (401, query 400, oversize 400): one response. CL+TE: chunked wins, connection closed, queued request never parsed. Conflicting `Content-Length`: 400                                                                                                                 | `review_boundary_http::a_request_hidden_in_an_unread_body_is_never_parsed`, `ambiguous_framing_is_refused`                        |
| Body cap and hashing are framing-independent                                                                     | Chunked body signed over the decoded bytes: 200. 70 000 bytes chunked, no length: 400 `body_too_large`                                                                                                                                                                                                      | `review_boundary_http::chunked_bodies_are_signed_and_capped_like_any_other`; `runtime_api.rs::bodies_over_the_limit_…`            |
| Unauthenticated traffic cannot fill the nonce cache                                                              | 32 bad-signature requests against a 4-entry cache, then a valid one: served                                                                                                                                                                                                                                 | `review_boundary_replay::unauthenticated_traffic_cannot_fill_the_replay_cache`                                                    |
| Replays inside the window are rejected                                                                           | Replay at +1 ms, +59 998 ms, +59 999 ms (edge case: finding 7)                                                                                                                                                                                                                                              | `review_boundary_replay::a_replay_inside_the_window_is_rejected`                                                                  |
| Tenant selection is by the exact signed tenant id; slot context cannot name a tenant or confuse types            | `Tenant-A`, `TENANT-A`, `tenant-a.`, `tenant-a_`, prefixes: no panels. Slot context with `tenantId`, object/array/number/129-char `jobId`: 400 `invalid_slot_context`; substituted inputs re-validated against the resource schema                                                                          | `review_boundary_tenancy::only_the_exact_signed_tenant_id_selects_installations`; `runtime_api.rs` (tenant C: no grant, no panel) |
| Host resources always receive the trusted tenant and actor, never anything from the runtime or the body          | Forged resolution (finding 2); body with `tenantId`/`actor`                                                                                                                                                                                                                                                 | `review-boundary.test.ts` (enabled); `slot-handler.test.ts::never takes tenant or actor from the body` (existing)                 |
| The SDK never reports `allowed` for anything but a complete, valid, matching 200 (given an honest responder)     | Non-200 (incl. 3xx, 204), invalid/duplicate-key JSON, extra/missing fields, wrong `traceId`, oversize, destroyed socket, refused connection, slow runtime, caller abort; **new:** body cut short of `Content-Length`, stalled body, chunked body without terminator, stale `allowed` for another trace      | `guard.test.ts` (existing); `review-boundary.test.ts` "properties that held"                                                      |
| The runtime never maps unknown state or failures to allowed                                                      | Failed reload → state unknown → 503 for every tenant (never "nothing installed"); in-flight requests keep the generation they pinned (`Arc`), so SIGHUP mid-evaluation cannot mix generations; > 8 guards → `limit_exceeded`                                                                                | `runtime_api.rs::unknown_installation_state_answers_503_until_a_reload_succeeds` (existing); code review of `api/mod.rs:172-214`  |
| Browser route: CSRF, content type, size, error hygiene                                                           | Missing/wrong CSRF header, `Sec-Fetch-Site` cross-site/same-site/none, foreign/`null`/scheme-mismatched `Origin`, `text/plain`, form encoding, latin1, > 16 KiB declared and streamed, BOM, lone surrogate. Errors are `{error, diagnosticId?}` with `no-store` and `nosniff`, never the runtime URL or key | `slot-handler.test.ts` (existing)                                                                                                 |
| Logs carry no secrets, bodies, inputs or slot context                                                            | Code review of every `tracing` call and SDK logger call; 401 reasons logged, never returned; unknown paths logged as `other`                                                                                                                                                                                | `guard.test.ts::logs IDs and kinds but never secrets…` (existing); `handlers.rs:627-636`                                          |
| Container hardening                                                                                              | Review of the Dockerfile and compose file                                                                                                                                                                                                                                                                   | Distroless, UID 65532, `read_only`, `cap_drop: [ALL]`, `no-new-privileges`, config mounted `:ro`, published on `127.0.0.1` only   |

## 5. Response authentication: options and recommendation

Constraint (from the project, added during the review): no RSA or elliptic-curve cryptography in
the project's own protocols. TLS 1.3 key exchange is (EC)DHE and its certificates are RSA or ECDSA,
so TLS and mTLS cannot be the primary mechanism on the SDK ↔ runtime link. The request side
already uses only HMAC-SHA256, and the response side should match.

| Option                                      | Stops port squatting  | Stops DNS/proxy/on-path forgery | Confidentiality | Works across containers/hosts | Crypto / cost                                                                                         |
| ------------------------------------------- | --------------------- | ------------------------------- | --------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------- |
| Loopback-only binding                       | No                    | Partly (no remote peers)        | No              | No                            | None. Already the default outside the image; the image binds `0.0.0.0` on the compose network         |
| Unix domain socket                          | Yes (file mode/owner) | Yes                             | Yes (local)     | Only with a shared volume     | None. Node needs an undici dispatcher with `socketPath`; not for pod-to-pod or remote                 |
| TLS / mTLS                                  | Yes                   | Yes                             | Yes             | Yes                           | ECDHE + RSA/ECDSA: **excluded by the constraint**. Also PKI and rotation, and a mesh can terminate it |
| **Response MAC, HMAC-SHA256 (recommended)** | Yes                   | Yes                             | No              | Yes                           | Symmetric only. One HMAC per response with a key derived from the existing secret; no PKI             |
| PSK AEAD mode (optional, on top)            | Yes                   | Yes                             | Yes             | Yes                           | Symmetric only (ChaCha20-Poly1305 or AES-256-GCM). No forward secrecy; bodies become opaque in logs   |

**Recommendation: a symmetric response MAC now.** It is end-to-end and independent of transport,
and it reuses the key, rotation procedure and shared test vectors the request signature already
has. It closes the network vector of findings 1 and 2 in every topology the spec allows: loopback,
compose and private network. HMAC-SHA256 with a 256-bit key keeps about 128-bit security against
quantum (Grover) attacks, so this link needs no post-quantum migration.

### 5.1 Wire sketch (`v1`, response direction)

```text
PRK       = HKDF-Extract(salt = "adaptive/v1", IKM = secret)             # RFC 5869, SHA-256
K_req     = HKDF-Expand(PRK, "adaptive/v1/request",  32)                 # see "Key separation"
K_resp    = HKDF-Expand(PRK, "adaptive/v1/response", 32)

STRING    = "adaptive-response-v1\n"
            KEY_ID "\n" STATUS "\n" METHOD "\n" PATH "\n"
            REQ_TIMESTAMP "\n" REQ_NONCE "\n" REQ_BODY_SHA256 "\n"
            RESP_BODY_SHA256 "\n"

headers   x-adaptive-key-id: <the key id the request was verified with>
          x-adaptive-response-signature: v1=<lower-case hex HMAC-SHA256(K_resp, STRING)>
```

- **Fields.** Every field is validated against the same patterns as the request fields before
  joining, so no field can inject a line feed. `STATUS` is three digits. `RESP_BODY_SHA256` covers
  the raw response bytes, including the empty body.
- **Verification in the SDK.** Before parsing, the SDK reads the body under the existing size
  limit, recomputes the MAC with the key id and nonce it sent, and compares in constant time
  (`crypto.timingSafeEqual` over the decoded bytes). A 200 with a missing, malformed or wrong MAC
  is `unavailable` with a new kind `unauthenticated_response`, logged at `error`. No `allowed`, no
  panel and no host resource call happens before verification succeeds. The `traceId` check stays
  as a consistency check, but it is no longer what binds a response to a request.
- **Key separation.** The response key must differ from the request key. Otherwise a response MAC
  could be replayed as a request signature for a crafted string, and the reverse. The prefix
  `adaptive-response-v1` already domain-separates the strings, but separate keys make the property
  independent of string formats. v1 requests sign with the raw secret, so there are two options:
  - **Compatible:** derive only `K_resp` now. HKDF-Expand with a single output block is an HMAC
    under the PRK, so it is a PRF-based KDF that `node:crypto` (`hkdfSync`) and the Rust `hmac`
    crate already provide.
  - **Clean (`v2` of the request scheme, next protocol bump):** sign requests with `K_req` as well,
    so the raw secret is used only as KDF input.
- **Replay of old responses.** A response verifies only for the request whose nonce, timestamp,
  path, method and body hash it names. The SDK draws a fresh 128-bit nonce per request and never
  reuses one, so a recorded response, even a genuine `allowed`, verifies for no other request. The
  SDK needs no response cache. An attacker can still delay or drop a genuine response, but the
  SDK's deadline (≤ 100 ms for guards) turns that into `timeout`, which fails closed. That is
  denial of service, which an on-path attacker always has.
- **Rotation.** The runtime answers with the key id the request was verified with. During rotation
  both keys are accepted and each response is MACed under the key its request used. `KEY_ID` is
  inside `STRING`, so a response cannot be re-labelled to another key.
- **Errors.**
  - The runtime MACs every response it sends **after** step 4 (signature verified): 200, the
    post-verification 400s (invalid document, context mismatch) and 503 (`replay_cache_full`,
    `installation_state_unknown`, timeout).
  - It must **never** MAC a response to a request that failed verification: 401, and the 400s sent
    before the signature is checked (query string, `content-encoding`, oversize body). A MAC over
    attacker-chosen nonces and hashes would be an oracle. `STATUS` is bound, so it could not become
    a 200, but there is no reason to offer it.
  - The SDK keeps failing closed on every non-200, with or without a MAC. A valid MAC only lets it
    trust the error code for diagnostics, for example to distinguish "runtime says state unknown"
    from "someone answered 503".
- **Health.** Stays unsigned and advisory. If the SDK ever gates behaviour on it, sign the probe
  and MAC the answer the same way.
- **Vectors and code.** Add `response` cases to `protocol/fixtures/signing/vectors.json`, computed
  independently as the request vectors were: a good MAC; tampered status, body, nonce and key id;
  a wrong key; and an empty body. Add `responseSigningString`/`signResponse`/`verifyResponse` next
  to `sign`/`verify` in both reference implementations.
- **Plain HTTP to non-loopback hosts.** With the MAC, plain HTTP is integrity-protected but not
  confidential. `resolveRuntimeConfig` should require an explicit opt-in (e.g.
  `transport: 'private-network'`) for a non-loopback `http:` origin unless the AEAD mode is on.

### 5.2 If the private link needs confidentiality: PSK AEAD, not TLS

Guard inputs carry tenant business data. If a deployment sends them across hosts or untrusted
networks, add an optional AEAD body mode with keys derived from the same secret:

- Per request, `K_msg = HKDF-Expand(PRK, "adaptive/v1/aead" ‖ REQ_NONCE, 32)`. A fresh key per
  request removes nonce-reuse risk entirely, so a fixed AEAD nonce per direction is safe (e.g. 0
  for the request body, 1 for the response body).
- Cipher: ChaCha20-Poly1305 (RFC 8439) or AES-256-GCM. Both are in `node:crypto`; the RustCrypto
  `chacha20poly1305` or `aes-gcm` crates would be a new, reviewable dependency.
- Associated data: the request string-to-sign fields, plus `STATUS` for responses. The AEAD tag
  then authenticates the response and replaces the response MAC header in this mode. The request
  HMAC stays, because the runtime needs it before it decrypts anything.
- Trade-offs:
  - **No forward secrecy.** Whoever obtains the pre-shared key decrypts recorded traffic. Mitigate
    with routine key rotation.
  - **Opaque bodies.** Debugging and observability tools lose plaintext bodies.
  - **Not needed for Phase 1 defaults** (loopback, single-host compose).

### 5.3 Defense in depth and future context

- **TLS or mTLS** remains acceptable as an **outer** layer when a deployment already mandates it,
  for example a service mesh. Our protocol must not depend on it, and the MAC stays on when it is
  used.
- **Non-cryptographic layers:** loopback binding, and Unix sockets for bare-metal sidecars.
- **Post-quantum signatures** are not needed on this link, which is symmetric. They matter for
  **Phase 3 artifact and snapshot signing**, where runtimes verify vendor signatures without
  holding a shared secret. Hash-based SLH-DSA (FIPS 205) is the candidate that also satisfies the
  no-RSA/EC constraint. That decision belongs to Phase 3, not to this boundary.

## 6. Residual risks

- **A compromised runtime is still trusted for decisions.** The MAC proves who answered, not that
  the answer is honest. A sandbox escape can forge `allowed` and steer resources (finding 2). The
  mitigations are WP-B's isolation work and an SDK-side installation view.
- **Clock coupling.** A host or runtime clock more than 30 s off turns every guard into
  `unavailable` (fail closed, but an outage). There is no skew diagnostic beyond the runtime's
  `warn` log of the 401 reason. Consider exposing the runtime's clock in health so the SDK can
  report skew.
- **Confidentiality.** Guard inputs and tenant and actor ids travel in plaintext unless the PSK
  AEAD mode (§5.2) or a Unix socket is used. The MAC does not change that. The AEAD mode has no
  forward secrecy.
- **Pure-route assumption.** Findings 6 and 7 are low only because every signed route is
  read-only. `read-records` and `write-record` need idempotency and durable replay protection.
- **Host duties.** `resolveContext` correctness, per-actor `authorize`, rate limiting of the slot
  route and of guarded endpoints, and the absence of a global HTTP proxy for runtime traffic are
  the host's. The SDK README should say so explicitly.
- **Not covered.** The P1-E integration, the React renderer, timing side channels, hyper and undici
  internals beyond black-box behaviour, and load beyond the PoCs' scaled-down limits. The DoS
  findings (3–5) were demonstrated with small limits (2 permits, 4 connections, 8 nonces). The
  production thresholds are derived from the defaults, not measured.

## 7. Top fixes before the Phase 1 gate

1. **Symmetric response MAC** (§5.1: HKDF-derived response key, HMAC-SHA256 over key id, status,
   request nonce, request and response body hashes; constant-time check in the SDK before any
   outcome is trusted). Fixes finding 1 and closes the network vector of 2. Also require an explicit
   opt-in for plain `http:` to non-loopback hosts.
2. **Per-tenant evaluation admission at the API layer** (finding 3), so the sandbox's fairness
   actually protects other tenants' required guards.
3. **Separate budgets for unauthenticated connections** and a keep-alive request cap (finding 4).
4. **Nonce cache:** timestamp-based expiry (fixes 7), per-key sizing and shorter skew, plus
   host-side rate limiting of the slot route (finding 5). Reject pre-start timestamps (finding 6).
5. **Config loading:** `O_NOFOLLOW | O_NONBLOCK` + `fstat`, and a reload watchdog (finding 8).
6. Small SDK fixes: authenticate before the slot lookup (10), require `allowedOrigins` in
   production (9), cap resource fan-out (11), and fix the protocol README drift (14).
