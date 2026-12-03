# P3-X: Phase 3 security review

Independent, adversarial review of Phase 3: signing and trust, the runtime's managed mode, the
management control plane and the build worker. Reviewed revision: `main` at `7b45566` ("Merge
P3-R: runtime managed mode with signed snapshot sync"). Branch `wp/p3x-security-review`.
Conclusions come from the code and from attacks run against it. ADRs and the Phase 3 documents
were read as requirements, not as evidence. Each finding has a proof-of-concept test that fails
today and is `#[ignore]`d with its id, so the gate stays green until H7 fixes it.

**Summary.** The core of Phase 3 held up.

- **Signature verification** is careful and identical in Rust and TypeScript. It covers domain
  separation, chain, purpose, time, key binding, strict parsing and canonicalization.
- **Snapshot acceptance** refuses everything the review threw at it: forged or foreign
  envelopes, other environments, replays, conflicting generations, tampered downloads,
  oversized or slow responses, and cache path tricks.
- **Isolation in management** held on every API and Inertia route traced: organization,
  application, environment and nested ids, credential kinds, scopes and roles, approval bound to
  the exact digest, and installation subset checks.
- **The build container's flags and the output collector** are sound.

No Critical or High finding.

The findings are at the edges:

- **Account takeover across organizations** in non-production deployments (P3-X 1).
- **Unbounded resource use:**
  - compile containers that outlive a dead worker (P3-X 2);
  - leaked output directories (P3-X 5);
  - upload quotas that race (P3-X 6);
  - runtime instance rows (P3-X 7).
- **No brute-force limit** on the management login (P3-X 3).
- **The runtime trusts the signed installation index** without checking it against the snapshot
  it accepted (P3-X 4).
- **A kill-switch edit that can go unnoticed** (P3-X 8).
- **A private key echoed** by `adaptive-keytool` (P3-X 9).

## 1. Scope

| Area              | Files                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Signing and trust | `crates/protocol/src/{signature,signing,canonical,json,utc,validate,checks}.rs`, `packages/protocol/src/{signature,signing,canonical,strict-json,utc,validate}.ts`, `crates/keytool`, `protocol/schemas/{signed-envelope,key-certificate,trust-root,signing-key,installation-snapshot,installation-index,runtime-sync-response}.schema.json`, ADR-0010, `docs/phase3/signing.md` |
| Runtime managed   | `crates/runtime/src/managed/{mod,accept,client,store}.rs`, `killswitch.rs`, `clock.rs`, `api/handlers.rs` (guards, slots, index endpoint), ADR-0008, `docs/phase3/runtime-sync.md`                                                                                                                                                                                               |
| Management        | `apps/management/src/{routes,http,actions,models,services,support,console}/**`, migrations, `resources/js/**` (XSS surface), the framework's default web middleware (`laravel-rust-http` 0.1.4), `docs/phase3/management.md`                                                                                                                                                     |
| Build worker      | `crates/build-worker/src/*`, `infra/build-worker/{Dockerfile,seccomp-compile.json,README.md}`, the guest SDK bundler it runs (`packages/guest-sdk/src/build/`), `docs/phase3/build-worker.md`                                                                                                                                                                                    |
| Cross-cutting     | `Cargo.lock`/`pnpm-lock.yaml` changes since `phase2-gate`, `deny.toml`, TLS configuration of every Phase 3 client                                                                                                                                                                                                                                                                |
| Out of scope      | P3-S (server SDK index cache and outage bypass, CLI), reviewed separately; the four known items in the brief (artifact envelopes verified at `now`; deny-all as `not_verified`; Docker socket is root-equivalent; Laravel Rust's ring TLS for the management DB pool)                                                                                                            |

## 2. Method

- Read every file in scope and traced each untrusted input to where it is used:
  - sync responses, artifact envelopes and blobs from the control plane or the network;
  - feature source from any engineer of any organization;
  - build output from the container;
  - bodies and ids from every API caller;
  - acks from runtimes;
  - the kill-switch file and key files from operators.
- Attacked the runtime through its fake control plane (`crates/runtime/tests/managed_support`),
  which signs with real SLH-DSA keys. Each attack was a sync response, an artifact, a blob, a
  generation or a cache state. Most were already refused by existing tests (§4); the ones that
  were not became PoCs.
- Attacked management through its HTTP test client:
  - cross-organization and cross-environment ids on every route;
  - token kinds, scopes and roles;
  - approval and install races;
  - worker lease theft, completions and blob substitution;
  - runtime blob reads outside the environment;
  - concurrent uploads, ack floods and the member and login flows.
- Ran real build containers from the existing `adaptive-build-worker:dev` image (labelled
  `p3b-test-p3x-*`, all removed afterwards) for the worker's lifetime and exit-code handling.
- Two read-only sub-reviews (management authorization and the build worker) supplied candidate
  findings. Every finding below was checked against the code and reproduced by its PoC before
  it was accepted. Candidates that did not reproduce, or were by design, are not listed.

Own stack: `COMPOSE_PROJECT_NAME=adaptive-p3x`, Postgres 54540, S3 8540, fresh
`ADAPTIVE_RUNTIME_KEYS`. No other project's containers or stack were touched.

## 3. Findings

| Id     | Severity | Area         | Summary                                                                                                                                                                 | PoC test                                                                                                 | Status (H7)                |
| ------ | -------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | -------------------------- |
| P3X-1  | Medium   | Management   | Outside `APP_ENV=production`, an owner who adds an unknown email keeps that account's password and can use it in any other organization that later adds the same person | `apps/management/tests/review_phase3.rs::an_inviting_owner_cannot_sign_in_as_the_invitee_elsewhere`      | fixed `6e1b1a3`            |
| P3X-2  | Medium   | Build worker | A guard with a top-level infinite loop keeps its compile container (2 CPUs, 1.5 GiB) running for ever if the worker dies mid-build; nothing sweeps old containers       | `crates/build-worker/tests/review_phase3.rs::a_killed_worker_leaves_no_build_container_running` (Docker) | fixed `65c1e7e`            |
| P3X-3  | Medium   | Management   | `POST /login` has no rate limit or lockout                                                                                                                              | `apps/management/tests/review_phase3.rs::repeated_failed_logins_are_throttled`                           | fixed `d3ba4d6`            |
| P3X-4  | Low      | Runtime      | The runtime activates a snapshot whose signed index does not match its installations, and serves that index to the SDK's outage bypass                                  | `crates/runtime/tests/review_phase3.rs::an_index_that_omits_a_guarded_tenant_is_refused`                 | fixed `b95ef04`            |
| P3X-5  | Low      | Build worker | A build that locks a directory nested deeper than 8 levels under `/out` leaves the whole output directory on the worker's disk                                          | `crates/build-worker/tests/review_phase3.rs::an_output_dir_with_a_locked_deep_directory_is_removed`      | fixed `acabe10`            |
| P3X-6  | Low      | Management   | The per-build upload quota is checked without a lock; parallel uploads store 90 MiB against a 64 MiB quota                                                              | `apps/management/tests/review_phase3.rs::concurrent_uploads_cannot_exceed_the_build_quota`               | fixed `e0434da`            |
| P3X-7  | Low      | Management   | One runtime credential registers unbounded runtime instances and can overwrite another instance's reported state                                                        | `apps/management/tests/review_phase3.rs::a_runtime_credential_cannot_create_unbounded_instances`         | fixed `cbfdde2`            |
| P3X-8  | Low      | Runtime      | A kill-switch policy edit that keeps the file's size and mtime is never read                                                                                            | `crates/runtime/tests/review_phase3.rs::a_policy_edit_with_the_same_size_and_mtime_takes_effect`         | fixed `d2faa0d`            |
| P3X-9  | Low      | Keytool      | A malformed private key file makes `adaptive-keytool` print the private key (JSON Schema errors quote the value)                                                        | `crates/keytool/tests/review_phase3.rs::a_malformed_private_key_file_is_never_echoed`                    | fixed `e04eae8`            |
| P3X-10 | Low      | Build worker | A container exit code of 125-127 is classified as a Docker failure, so the build is abandoned without a report and re-leased                                            | `crates/build-worker/tests/review_phase3.rs::a_container_exit_code_of_126_is_the_builds_own` (Docker)    | fixed `65c1e7e`            |
| P3X-11 | Info     | Management   | No production path to issue, rotate or revoke the platform build-worker credential                                                                                      | none (a missing capability)                                                                              | fixed `5b5c0f0`            |
| P3X-12 | Info     | Management   | Rollback re-enables an installation that was disabled                                                                                                                   | none (design question)                                                                                   | fixed `3c5674f`            |
| P3X-13 | Info     | Signing      | Online key certificates may last up to 10 years (`--days` ≤ 3650) and verifiers set no ceiling                                                                          | none (policy)                                                                                            | fixed `44c0df1`, `bcaacc4` |

All findings are fixed on `wp/h7-phase3-security` (H7); the Status column names the commits.
The PoCs are no longer ignored: they run as regression tests in the normal suites and pass.

```sh
cargo nextest run -p adaptive-runtime --test review_phase3      # needs mise run guests:build
cargo nextest run -p adaptive-keytool --test review_phase3
mise run build-worker:test                                       # Docker; includes review_phase3
mise run management:test -- --test review_phase3                 # needs mise run infra:up
```

Observed failures before the fixes (2026-12-03):

| Id     | Observed                                                                          |
| ------ | --------------------------------------------------------------------------------- |
| P3X-1  | `login 302 Found, /orgs/globex/members 200 OK`                                    |
| P3X-2  | `build containers still running after the worker died: ["e2dd357cbbdd"]`          |
| P3X-3  | 30 × `302`, never `429`                                                           |
| P3X-4  | `Activated(1), served tenants {}`                                                 |
| P3X-5  | `/tmp/p3b-out-… was left on the host`                                             |
| P3X-6  | `94371840 bytes recorded against a 64 MiB quota (statuses [204, 204, 204])`       |
| P3X-7  | `150 runtime instances registered by one credential`                              |
| P3X-8  | `poll returned false`                                                             |
| P3X-9  | stderr `schema: /privateKey: "<the 86-character private key>==" does not match …` |
| P3X-10 | `left: Docker(126)`                                                               |

### P3X-1: account pre-hijack across organizations outside production (Medium)

**Attacker:** an owner of any organization on a deployment whose `APP_ENV` is not exactly
`production`. Staging, demo, `prod` and `preprod` all count as non-production
(`laravel-rust-core` `config/app.rs`: `*self == Self::Production`).

**Evidence:**

- `apps/management/src/actions/members.rs:65-95` (`members::add`):
  - An existing email is attached without the person's consent (`Some(user) => (user, None)`).
  - An unknown email outside production creates a global `users` row with
    `laravel::str::random(24)` as its password.
- `src/http/handlers/members.rs` shows that password to the inviting owner (`invited.password`).
  Nothing forces a reset, and removing the member from the organization leaves the account in
  place.

**Exploit:**

1. Owner A adds `victim@corp.test` and reads the password. Owner A may then remove the member
   again.
2. Later, owner B adds the same person to organization B as a publisher. The existing account is
   attached, so B sees no password.
3. A signs in as the victim and acts in B with publisher rights: approving, installing and
   disabling features in B's customer apps.

The PoC does exactly this and reaches `/orgs/globex/members` (200).

In production the same code answers "No user has this email", which lets any owner enumerate
platform accounts (Low; same fix area).

**Fix:**

- Never hand a usable password to a third party. Create the account disabled with a
  one-time, expiring set-password link, or use an invitation the invitee accepts.
- Only attach an existing account after the invitee accepts.
- Gate the dev shortcut on an explicit `ADAPTIVE_DEV_INVITES=1`, not on `APP_ENV`.
- Answer the same way whether or not the email exists.

### P3X-2: compile containers outlive a dead worker (Medium)

**Attacker:** any engineer who can push source to any organization. No sandbox escape is
needed. The trigger is ordinary: the worker process ends during a build (a deploy's SIGKILL
after the stop grace period, an OOM kill, a crash).

**Evidence:**

- The only time limit on a container is the worker's own `wait_until` deadline followed by
  `guard.kill()` (`crates/build-worker/src/sandbox.rs:385-399`; the code notes that killing
  the attached client would leave the container running).
- `ContainerGuard::drop` does not run on SIGKILL or abort.
- The container has no limit of its own: no `--stop-timeout`, no in-image `timeout`, no
  `RLIMIT_CPU`.
- Nothing ever removes leftover `dev.adaptive.build-worker` containers, and the CLI always uses
  label value `1` (`SandboxConfig::default`).
- The first SIGTERM only drains (`control.rs`), and a build may take 2 × 180 s plus host
  verification, while orchestrators send SIGKILL after 10–90 s.

So a top-level `while (true) {}` in a guard, which reaches the Wizer step (see `hostile.rs`),
spins at `--cpus 2`, 1.5 GiB until someone notices. The reproducibility run doubles it.
Re-leasing repeats it up to `max_attempts`. The PoC starts the real worker on that source,
SIGKILLs it during compile, and finds the container still running 10 s later. It rewrites the
label through a `docker` wrapper so that it only ever touches its own containers.

`build-worker.md` says the container is "removed on exit even if the worker dies"; that is only
true if the container exits by itself.

**Fix:**

- Bound the container from inside: a tiny trusted entrypoint wrapper in the image that sets
  `RLIMIT_CPU` and an `alarm` and execs the step (or `timeout -s KILL` if coreutils is added).
- Give each worker instance a unique label and sweep (`docker rm -f`) containers with the
  worker's label at start-up.
- Give the SIGTERM drain a deadline after which it cancels the build.

### P3X-3: no brute-force protection on the management login (Medium)

**Attacker:** anyone who can reach the management UI. Precondition: a guessable password; the
control plane has no MFA.

**Evidence:**

- `apps/management/src/routes/web.rs:16-19` puts only `RedirectIfAuthenticated` on
  `POST /login`.
- `sessions::store` calls `auth.attempt` directly.
- The framework's web group does not install `Throttle`.
- 30 wrong passwords in a row for the owner return 30 × 302 and never 429.

A management account can approve and install code that runs inside customers' applications, so
online guessing is worth defending against.

**Fix:** a throttle on `POST /login` keyed by normalized email and by client IP (for example 5
per minute per email, plus a larger per-IP budget), with a generic error and audit events for
lockouts. Plan MFA for owners and publishers.

### P3X-4: the runtime does not check the index against the snapshot it accepts (Low)

**Attacker:** someone who can get one index signed that does not describe its snapshot:

- a compromised or buggy publisher path (`installation_index_for`); or
- a key certified only for `index`, if the purposes are ever split across keys (the protocol
  supports that), combined with control of the runtime's network path or the control plane's
  responses.

**Evidence:** `accept::verify_candidate` (`crates/runtime/src/managed/accept.rs:128-196`) binds
the index to the snapshot by generation, snapshot digest, environment, app and `notAfter` only.
The `tenants` map is never compared with the snapshot's installations and their manifests'
`logic` hooks.

The runtime serves this index unchanged on `GET /v1/installation-index`. The SDK treats a tenant
or hook missing from a verified index as a proof that no guard exists, and lets the operation
proceed during a runtime outage (ADR-0008, `installation-index.schema.json`).

In the PoC, the snapshot installs the guarded feature for tenant A while the index has
`tenants: {}`. The runtime activates generation 1, evaluates tenant A's guard, and serves an
index that says tenant A has none.

**Impact:** a signed index can disable a tenant's required guards during any runtime outage. The
runtime holds everything needed to catch it: after `build`, it has the snapshot and every
manifest.

**Fix:** in `build_in` (or right after it), compute
`installation_index_for(&snapshot, &manifests)` and refuse the generation
(`index_mismatch`) unless it equals the signed index payload. This is cheap and makes the index
exactly as trustworthy as the snapshot.

### P3X-5: deep locked directories leak build output on the host (Low)

**Attacker:** code execution inside the build container as the build user (a toolchain
compromise or a Wasm/QuickJS/esbuild escape). That is the precondition of the documented "/out
disk fill" risk, but the impact is worse than documented: the data persists and adds up across
builds.

**Evidence:**

- `OutputDir::drop` restores permissions through `make_removable`
  (`crates/build-worker/src/sandbox.rs:769-782`), which returns at `depth > 8`.
- `TempDir`'s drop ignores the failed `remove_dir_all`.
- A non-root worker runs builds as its own uid, so the build can `chmod 0500` its own directory
  at `out/d0/…/d7`. The PoC does this with a 1 MiB file and the whole `p3b-out-*` directory
  stays.

**Fix:**

- Walk the tree without a depth limit and without recursion, using `openat` with
  `O_NOFOLLOW | O_DIRECTORY` (rustix) and `fchmod` on each directory fd before reading it.
- Alert when removal fails.
- Consider a dedicated build uid that is not the worker's (no user-namespace remap today).

### P3X-6: upload quota race (Low)

**Attacker:** the holder of the platform build-worker credential and a live lease, i.e. a
compromised worker host.

**Evidence:** `apps/management/src/actions/build_worker.rs:115-152` (`upload`):

- The blob count and byte sum are read without a lock, the blob is written
  (`blobs::put_expected`), and only then does a locked transaction re-check the lease, not the
  quota.
- Three parallel 30 MiB uploads under one lease all return 204, and 90 MiB is recorded against
  the 64 MiB quota.
- Blobs written before a refused transaction stay in S3 and `blobs`, with no garbage collection.

**Fix:**

- Reserve quota inside the `locked_run` transaction, for example by inserting the
  `build_run_blobs` row (or a reservation) first and re-checking count and sum under the run
  lock.
- Write the object only after that.
- Collect unreferenced blobs.

### P3X-7: unbounded runtime instances per credential (Low)

**Attacker:** a holder of a runtime credential. It lives at the customer site and is often
shared by several runtime replicas.

**Evidence:** `apps/management/src/actions/runtime_sync.rs:109-198` (`ack`):

- Every new `instanceId` inserts a `runtime_instances` row (and an audit event when the state
  changes), with no cap. The PoC registers 150.
- The environment page shows the newest 100, so a flood hides the real runtimes.
- Reusing a real instance's id overwrites its state, generations and `lastError`.
- Installation "observed" state is safe, because it needs a real (generation, snapshot) pair of
  the environment.

**Fix:**

- Cap instances per credential and per environment, and expire stale ones.
- Bind an `instanceId` to the credential that first registered it.
- Rate-limit acks per credential.

### P3X-8: kill-switch edits that keep size and mtime are missed (Low)

**Attacker:** none. This is an operational failure of a safety control. It is triggered by tools
that preserve timestamps (`cp -p`, `rsync -t`, `tar x`, `install -p`, some config managers) or by
a file system with coarse mtimes.

**Evidence:**

- `KillSwitchFile::poll` (`crates/runtime/src/killswitch.rs:234-237`) treats the same length and
  modification time as "unchanged" and never reads the file, although `read_policy` computes the
  digest.
- An emergency edit that only changes a tenant or feature id (same length) is silently not
  applied. The PoC retargets a deny from `tenant-b` to `tenant-a`, and the old policy stays in
  force.

**Fix:** re-read and compare the digest on every poll (the file is at most a few KiB and the
poll runs every 2 s), or at least when the mtime is within the file system's granularity of
"now". Also compare inode and ctime.

### P3X-9: `adaptive-keytool` prints a malformed private key (Low)

**Attacker:** none. This is a secret leak to terminals and CI logs on an operator mistake, for
example re-encoding the key with padding or a stray character.

**Evidence:**

- `crates/protocol/src/validate.rs:69-82` formats `jsonschema` errors, which quote the
  instance (`"<value>" does not match "^…$"`).
- `FileSigner::read` returns that text in `KeyFileError::Invalid`, and `adaptive-keytool`
  prints it (`crates/keytool/src/main.rs:149-151`).
- In the PoC, 86 of the 88 characters printed are the real private key. Management's signer
  avoids this with its own `describe`; the TypeScript validator (Ajv) does not quote values.

**Fix:**

- Map `KeyFileError::Invalid` to a value-free message in `FileSigner::read` itself, as
  management's `describe` does (stage and instance path only), so every caller is safe.
- Optionally, stop quoting values in `validate_schema` for documents marked secret.

### P3X-10: exit codes 125-127 make a build "retryable" (Low)

**Attacker:** control over the exit status of the container's main process. No way was found for
guard code or the bundler to produce 125-127 without code execution in the container.

**Evidence:**

- `classify` (`crates/build-worker/src/sandbox.rs:589-596`) maps 125-127 to `Exit::Docker`.
  Attached `docker run` passes the container's own code through, so the two cannot be told
  apart.
- `pipeline` turns this into an infrastructure error, and the lease loop returns
  `Processed::Abandoned` (`control.rs:719`): no report and no completion.
- Management then re-leases the build until `max_attempts`.
- `process.exit(126)` in a real container is classified as `Docker(126)`.

**Fix:** tell the cases apart. Use `docker create` + `docker start -a` (a failure before start is
Docker's), or `--cidfile` plus `docker inspect` of `State.StartedAt`/`State.ExitCode`. Treat a
started container's exit code as the build's.

### P3X-11: no production lifecycle for the build-worker credential (Info)

- `credentials::issue_build_worker` is only called by `console/seed_dev.rs`, which refuses
  production.
- `credentials::revoke` filters by organization, and worker credentials have none.
- This is the most powerful token in the system: it leases every organization's builds and
  receives their source and contracts. Revoking it today means editing the database by hand.

**Recommend:** console commands to issue, list and revoke worker credentials, and a short expiry
on them.

### P3X-12: rollback re-enables a disabled installation (Info)

`installations::rollback` (`apps/management/src/actions/installations.rs:249-255`) sets
`desired_state: Enabled`. A feature disabled during an incident comes back on when someone rolls
it back, which is the same role but may surprise a responder.

**Recommend:** keep the desired state on rollback, or name the action "roll back and re-enable"
and audit it as such.

### P3X-13: online certificate lifetime has no ceiling (Info)

- `adaptive-keytool certify --days` accepts up to 3650 days (`main.rs:255`).
- Verifiers accept any validity window.
- The plan calls online keys "short-lived" (90 days in `dev-keys.sh`). With no revocation list,
  a leaked online key with a long certificate stays valid until it expires.

**Recommend:** cap `--days` (for example at 180), and have the verifiers refuse certificates whose
window exceeds a protocol maximum.

## 4. Checked and sound

### Signing and trust

- **Domain separation:** the signed message is `adaptive-signature-v1\n<payloadType>\n<JCS
  payload>` and the FIPS 205 context is the payload type. A signature can't move between payload
  types, and a key certificate can't be used as anything else.
- **Chain:**
  - Only roots in the trust root sign certificates.
  - The certificate's `issuer` must be the signing root, and an online key can't certify itself.
  - The nested certificate is one level only (the schema's `certificateEnvelope` has no
    `certificate`).
  - A key certificate envelope with a certificate, or any other envelope without one, is refused
    at the semantic stage.
  - A root can't sign a snapshot directly, because a certificate is required.
- **Binding:**
  - The envelope's `keyId` and `alg` must equal the certificate's.
  - The public key comes from the certificate, never from the envelope.
  - The purpose comes from the payload type.
  - The time check is `notBefore ≤ now < notAfter` at the verifier's clock.
- **Canonicalization and parsing:**
  - The verifier re-canonicalizes the parsed payload (JCS via `serde_json_canonicalizer`, numbers
    via ECMAScript formatting).
  - Strict I-JSON rejects duplicate names at any depth, numbers out of double range, BOMs and
    lone surrogates. This holds even with `arbitrary_precision` enabled by laravel-rust.
  - Schemas cap integers at 2^53−1, so Rust and TS sign the same bytes.
- **Rust/TS parity:**
  - Same check order and error codes, and the same UTC parser (no `Date.UTC` two-digit-year
    trap; impossible dates refused in both).
  - The shared fixtures in `protocol/fixtures/signatures/` include a Node-signed envelope
    verified by Rust.
  - No document was found that one side accepts and the other rejects. Only the error text
    differs (see P3X-9).
- **Key files:**
  - Private keys are written with `create_new` and mode 0600, and refused when group or others
    can access them.
  - Seeds are re-derived and the whole private key is compared, so Node's acceptance of a
    mismatched `PK.root` is not inherited.
  - Key material is zeroized on drop and redacted in `Debug`.
  - The TS `signerFromKeyFile` probes a signature before use.
- **Management signer:** it checks the chain against the trust root at start and before every
  signature, refuses an invalid certificate, never logs key material, and its snapshot lease is
  clamped to the certificate's `notAfter`.
- **`slh-dsa` 0.2.0-rc.5:**
  - Pinned with `=` and the only new crate besides `sha3`/`keccak`.
  - Named only in `adaptive_protocol::signature`.
  - The ACVP subset runs on every `check`.
  - `fips205` is a byte-identical fallback.
  - Remaining risk: a release candidate with no audit (§5).

### Runtime managed mode

- **Snapshot acceptance:**
  - Signatures and chain, the environment id (UUIDv7, which is globally unique, so another
    organization's same-named environment can't be substituted), protocol, `notAfter > now`,
    and the index's generation, digest, app, environment and lease.
  - Replay below the active generation or the persisted highest marker is refused, as is the
    same generation with another digest.
  - Covered by `managed_sync.rs`: invalid signature, untrusted root, expired or not-yet-valid
    certificate, wrong purpose, other environment, replay and conflict, expired snapshot, artifact
    digest and app mismatch, blob digest and size, cut-short download, missing artifact,
    rollback-as-new-generation, foreign index.
- **Downloads:**
  - Every response body is capped by its document's byte limit (blobs by the declared size),
    with a whole-exchange timeout (30 s; 300 s per blob).
  - Redirects are not followed.
  - The bearer goes only to the configured host.
  - TLS is 1.3 with X25519MLKEM768 only, and plain HTTP only to loopback unless explicitly
    allowed.
- **Cache:**
  - The directory must be owned by the runtime and not group- or world-writable, and it is set
    to 0700.
  - Digests are validated (`sha256:` + 64 lowercase hex) before any path is built, so there is no
    traversal through names.
  - Files are read capped and refused unless they are regular files.
  - Writes are atomic.
  - Everything restored is fully re-verified, and staging is wiped.
  - Artifact file paths come from the schema-validated descriptor and are written as bytes, never
    links.
- **Activation:** build first, persist, then swap. In-flight requests keep their generation. A
  refusal leaves last-known-good active and is reported in `lastError`.
- **Kill switch:**
  - A deny wins before any guard runs, and also applies in the expired and unknown states (they
    fail closed anyway).
  - A disable of a guarded feature needs `overrideRequired`.
  - A file that is invalid at start denies everything; a file that turns invalid later keeps the
    previous policy and is reported.
  - The file is read as a regular file with a size cap.
- **Expiry:** at `notAfter` guards return `unavailable` `snapshot_expired` and slots resolve to
  nothing. The index stays served, and the SDK checks `notAfter`.

### Management control plane

Mostly from the management sub-review, then re-read here.

- **Credentials:**
  - User, runtime and worker tokens are checked by kind before scope.
  - A runtime token needs `runtime:sync` and is bound to its environment; a worker token needs
    `build:lease`.
  - Tokens are 44 CSPRNG alphanumerics, and only SHA-256 is stored (unique index, constant-time
    re-compare).
  - Expiry and revocation are checked on every use.
  - The role is re-read on every call, so removing a member revokes their tokens.
  - Tokens can't mint tokens or manage credentials or environments.
- **Roles:** engineers can't approve, install or activate; publishers can't push or build; only
  owners manage members, credentials and environments; the last owner is protected under a
  `FOR UPDATE` lock.
- **Isolation:** every scope is resolved through the caller's organization. Nested ids (draft
  revision, build, artifact, contract, tenant, membership, credential, audit) are each checked
  against their parent. `org_isolation.rs` and `ui_access.rs` cover it.
- **Approval:**
  - The build must be `Succeeded`, and the submitted digest must equal the run's
    `artifact_digest`.
  - The artifact is created atomically with the transition and is immutable afterwards (trigger,
    unique `build_run_id`).
  - Install requires an approved artifact of the same app and feature, grants ⊆ requested,
    collections ⊆ declared, and contract compatibility, all under the environment lock.
- **Build-worker endpoints:**
  - The lease token is re-checked under `FOR UPDATE` with expiry, so a foreign, expired or
    requeued lease gets 409.
  - Completion is idempotent, and a contradicting one gets 409.
  - Blobs are accepted only by their uploaded digest and size.
  - The descriptor's app, feature, source, contract, run and report are cross-checked.
  - Bytes are re-hashed on put and get.
- **Runtime sync:**
  - Artifacts and blobs are served only when a retained generation of the credential's own
    environment references them.
  - Acks match only the environment's own (generation, digest) and never regress.
- **Publisher:** generations are allocated under the environment row lock plus
  `UNIQUE(environment_id, generation)`. Only enabled and approved installations are included, and
  a reissue happens when the lease is half spent.
- **Web and API surface:**
  - CSRF: the default web group has `PreventRequestForgery`, and the API is bearer-only with
    `credentials: false` CORS.
  - XSS: there is no `dangerouslySetInnerHTML`, and tree data never reaches `href`, `src`,
    `style` or handlers. The preview renders into a shadow root with a simulated client, and
    worker reports are sanitized.
  - Body caps, strict I-JSON, and offline schema compilation with a size-capped regex engine.
- **Secrets:** issued tokens and passwords appear only in the response, with `encrypt_history`.
  Audit events record prefixes and scopes, never secrets, and hashes are `#[serde(skip)]`.

### Build worker

Mostly from the build-worker sub-review, then re-read here.

- **`docker run`:**
  - `--network none`, `--read-only`, `--cap-drop ALL`, `no-new-privileges` and `--ipc none`.
  - pids, memory (equal to swap) and CPU limits, plus ulimits for core, nofile and fsize.
  - A non-root user and size-capped `noexec,nosuid,nodev` tmpfs mounts.
  - `/src` read-only, `--pull never` by image id, no logs and no worker environment.
- **Arguments:** bind-mount paths with `,`, `=`, `"` or a newline are refused, and labels, env
  keys and env values are checked. User strings only appear after the image id, and stems are
  quoted in the compile script.
- **seccomp:** Docker's default profile plus `getrandom` → ENOSYS. No io_uring, keyctl,
  userfaultfd or kexec. Namespace syscalls require the dropped `CAP_SYS_ADMIN`.
- **Determinism:** libfaketime takes only constants from the worker, and `/dev/urandom` is
  `/dev/zero` read-only.
- **Source intake:**
  - Strict path syntax, a case-folded duplicate check, and count, size and UTF-8 limits.
  - A layout allow-list with no `package.json` or `tsconfig.json`.
  - Writes use `O_EXCL` into a fresh temporary directory, and reads use `O_NOFOLLOW`.
- **Bundler:** every specifier resolves inside the root (realpath checked at resolve and at
  load), `require` and dynamic `import()` are errors, `tsconfigRaw: {}`, and esbuild runs with an
  empty environment from `/opt/adaptive`.
- **Output collection:**
  - An `lstat` walk, with `O_NOFOLLOW|O_NONBLOCK` and checks on the descriptor (same inode,
    `nlink == 1`).
  - Count, depth and size caps, and expected names only.
- **Lease loop:**
  - 8 MiB response cap and a 30 s whole-exchange timeout.
  - No redirects.
  - The lease is fully decoded, and the run id is checked as a UUIDv7 before it is used in a path.
  - TLS 1.3 with ML-KEM only, and bounded retries.
- **Reports:** streams capped at 64 KiB and diagnostics at 500 bytes, absolute paths redacted,
  control and bidi characters escaped, and infrastructure errors never uploaded.

### Cross-cutting

- **ADR-0010:**
  - No RSA or ECC is introduced. The only new Rust crates since `phase2-gate` are `slh-dsa`,
    `sha3`, `keccak` and the in-tree `adaptive-keytool`.
  - `p256`/`ecdsa` are in the tree only through `aws-sigv4` (laravel-rust's S3 client, pre-existing
    since Phase 0, SigV4A). Our protocols do not use them.
  - Every Phase 3 TLS client (runtime and worker) is TLS 1.3 with X25519MLKEM768 only.
- **Dependencies:** `cargo deny --locked check`: advisories, bans, licenses and sources are all
  ok. The new npm entries are test-only catalog packages.
- **Secrets in logs:** runtime and worker credentials are redacted in `Debug` and never logged.
  Refusal messages are sanitized and truncated. The one leak found is P3X-9.
- **Phase 2 regressions:** none found. The local-mode pipeline (`verify_feature_bundle`,
  `Installations::assemble`) backs managed mode unchanged, and the Phase 2 review tests still
  pass in the gate.

## 5. Residual risks

- **`slh-dsa` is a release candidate with no independent audit.** It is mitigated by the exact
  pin, the ACVP subset in CI and the `fips205` fallback. Re-run the ACVP subset on every bump.
- **Rollback after cache loss.**
  - The replay floor (the highest generation ever activated) lives only in the runtime's cache
    directory.
  - A runtime with an ephemeral cache (a container without a volume) that restarts accepts any
    validly signed older generation still within its lease. A disable or rollback can then be
    undone for up to one lease (24 h by default) by whoever controls the control plane's
    responses.
  - Recommend a persistent cache volume in the operator docs, or a minimum generation in the
    runtime's configuration.
- **Freeze within the lease.** A malicious control plane, or a network attacker who can block
  traffic, can withhold a newer generation (for example a disable) until the active lease ends.
  This is by design (ADR-0008); the lease length is the bound.
- **Host clock.** Expiry and certificate checks trust the runtime host's clock (ADR-0008, out of
  scope).
- **Build container hardening notes**, short of findings:
  - `/out` is the only writable mount that also allows execution.
  - There is no user-namespace remap, so the build shares the worker's uid and its kernel limits.
  - Docker CLI `proxies` from the worker host's `~/.docker/config.json` would reach the
    container's environment. Run the CLI with an empty `DOCKER_CONFIG`.
  - The worker's credential file is read whole before its 4 KiB size check (operator-chosen
    path).
- **Platform trust in the worker.** Management cross-checks every identifier in a completion,
  but not that the manifest's permissions and `requires` match the draft's `feature.json`, and
  it can't check the Wasm. The publisher's review of the permissions shown is the control.
  Documented; the comment that "the worker is untrusted" overstates it.
- **Known items** (not re-reported): artifacts verified at `now` (H7: installed artifacts are
  now re-signed under each new certificate, ADR-0008); deny-all as `not_verified` (H7: now the
  typed `unavailable` kind `kill_switch`); the Docker socket is root-equivalent; the ring TLS
  gap in the management DB pool.

## 6. Gate

`mise run check` passes on `wp/p3x-security-review` with every PoC ignored. The commands and
observed failures of the PoCs are in §3.
