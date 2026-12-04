# Threat model (Phase 0 draft)

- **Status:** draft. Nothing in this document is implemented or verified yet. Every control is a
  requirement that later phases must meet and prove with the tests in the
  [traceability table](#7-traceability).
- **Date:** 2026-12-02
- **Spec refs:** §2, §3, §4.3, §4.5, §5, §6, §8, §9, §10, §11, §15, §18
- **Related ADRs:** [0003](adr/0003-local-data-plane-runtime-sidecar.md) (sidecar),
  [0006](adr/0006-pure-synchronous-guard-hooks.md) (guards),
  [0007](adr/0007-declarative-ui-protocol.md) (UI),
  [0008](adr/0008-versioning-revocation-offline-policy.md) (versioning/revocation)

## 1. Scope and assumptions

**Terms.** The **vendor** is the SaaS company that integrates us (our customer). A **tenant** is
one of the vendor's customers. An **end user** is a person in a tenant who uses the vendor's app.
The **host** is the vendor's application, including the backend that embeds `@eachform/server`.

**In scope:** the browser surface added by `@eachform/react`, the host SDK, the runtime sidecar
and its guest sandbox, runtime feature storage, snapshot and artifact sync, the control plane
(management app, queue worker, control database), the build worker, the object store and the AI
provider integration.

**Assumptions** (if any of these fails, the model has to be revisited):

1. **The host is trusted for its own deployment.** That covers the host's code, its operators, its
   authentication and session handling, its clock, its network configuration and its runtime
   configuration, including the kill switch. We do not defend the host against itself. A
   compromised host app is out of scope.
2. The host calls `evaluateGuard` on every authoritative path for a guarded operation (API,
   mobile, batch). We can check this with tests in the reference apps. We cannot enforce it in
   vendor code.
3. Initial feature authors are trusted vendor engineers (§1). Their **output** is still untrusted
   (§2, §11). So is anything an AI generates on their behalf.
4. The runtime runs on a private network with no public endpoint (ADR-0003).
5. TLS protects every network hop that crosses a host boundary.
6. This is a prototype. No production deployment happens until there has been a threat-model
   review, isolation and fault tests, a dependency review and an external security review (§11).

## 2. Assets

| ID  | Asset                                                                                                                           | Property that matters                        |
| --- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| A1  | Host authoritative records and business invariants (jobs, evidence, approvals)                                                  | Integrity                                    |
| A2  | Tenant feature data in runtime storage                                                                                          | Confidentiality and integrity **per tenant** |
| A3  | Host identity, session and authorization decisions                                                                              | Integrity (must not be bypassed or widened)  |
| A4  | Artifact and snapshot signing keys                                                                                              | Confidentiality, controlled rotation         |
| A5  | Credentials: runtime pull, host↔runtime auth, runtime DB, control DB, object store, CI tokens, vendor sessions, AI provider key | Confidentiality, scope, revocability         |
| A6  | Feature artifacts and installation snapshots                                                                                    | Integrity, authenticity, freshness           |
| A7  | Feature source, drafts and build reports (vendor IP)                                                                            | Confidentiality, integrity                   |
| A8  | Contract bundles (they describe host internals)                                                                                 | Confidentiality, integrity                   |
| A9  | Audit log                                                                                                                       | Integrity, completeness (append-only)        |
| A10 | Availability of guarded host operations                                                                                         | Availability with bounded latency            |
| A11 | Build toolchain and pinned dependencies                                                                                         | Integrity                                    |

## 3. Trust boundaries

```mermaid
flowchart LR
  subgraph Browser["End-user browser (untrusted input)"]
    UI["Host page + @eachform/react renderer"]
  end

  subgraph Vendor["Vendor deployment (host-trusted)"]
    HB["Host backend + @eachform/server"]
    HDB[("Host DB (authoritative records)")]
    subgraph Private["Private network"]
      RT["Runtime sidecar (Rust)"]
      subgraph Sandbox["WASM sandbox (untrusted guest)"]
        G["Feature guard"]
      end
      RDB[("Runtime DB (feature storage)")]
    end
  end

  subgraph Control["Our control plane"]
    MG["Management app + queue worker"]
    CDB[("Control DB")]
    OS[("Object store (artifacts)")]
  end

  subgraph Build["Build plane (isolated, disposable)"]
    BW["Build worker (untrusted source)"]
  end

  AI["AI provider (external)"]
  CI["Vendor CI"]
  VE["Vendor engineer browser"]

  UI -- "TB1: same-origin route, host session" --> HB
  HB --> HDB
  HB -- "TB2: authenticated private API" --> RT
  RT -- "TB3: JSON in / result out only" --> G
  RT -- "TB5: scoped DB role" --> RDB
  RT -- "TB4: outbound pull, signed snapshots, ack" --> MG
  MG --> CDB
  MG -- "TB7" --> OS
  MG -- "TB6: queue job, no prod secrets" --> BW
  BW -- "TB7: write build outputs only" --> OS
  MG -- "TB8: synthetic fixtures, no live records" --> AI
  CI -- "TB9: scoped contract token" --> MG
  VE -- "TB10: vendor login" --> MG
```

| Boundary | Between                            | What crosses it                                    | Main rule                                                                     |
| -------- | ---------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------- |
| TB1      | Browser → host backend             | Slot requests, action triggers, UI trees back      | Browser input is a hint. Tenant/actor come from the host session.             |
| TB2      | Host backend → runtime             | Trusted context envelope, guard input, storage ops | Runtime authenticates the host caller. Schemas validated on both sides.       |
| TB3      | Runtime → guest                    | One JSON input, one bounded JSON result            | No imports except the ABI. Hard limits. No state reused across calls.         |
| TB4      | Runtime → control plane            | Snapshot/artifact pulls, acks                      | Runtime pulls. It verifies signature, environment and generation.             |
| TB5      | Runtime → runtime DB               | Scoped record reads/writes                         | Runtime-only role. Every key includes app, environment, tenant and feature.   |
| TB6      | Control plane → build worker       | Exact draft revision, pinned toolchain             | No production secrets, no network, disposable.                                |
| TB7      | Control plane/build → object store | Artifacts by digest                                | Least-privilege keys. Writes by the build worker are verified before signing. |
| TB8      | Control plane → AI provider        | Contract descriptions, schemas, synthetic data     | No live tenant records. Model output is untrusted.                            |
| TB9      | Vendor CI → control plane          | Candidate contracts, compatibility runs            | Scoped, hashed, expiring tokens. No implicit promotion.                       |
| TB10     | Vendor engineer → control plane    | Drafts, approvals, installs                        | Org/app/env ownership checked on every route. Roles.                          |

## 4. Actors

| ID   | Actor                                                                        | Source         | Typical goal                                                                     |
| ---- | ---------------------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------- |
| AC1  | Malicious tenant                                                             | §11            | Read or change another tenant's data; get features or grants it was not given    |
| AC2  | Malicious AI-generated code                                                  | §11            | Escape the sandbox, exfiltrate data, weaken a guard, exhaust resources           |
| AC3  | Compromised feature author                                                   | §11            | Ship a backdoored feature, widen grants, approve its own work                    |
| AC4  | Untrusted build dependency                                                   | §11            | Run code at build time, poison artifacts, steal build credentials                |
| AC5  | Malformed artifact (accidental or crafted)                                   | §11            | Crash or confuse the runtime/renderer, bypass validation                         |
| AC6  | Stale registry                                                               | §11            | Keep revoked or outdated code active, replay old state, look empty on cold start |
| AC7  | Holder of compromised runtime credentials                                    | §11            | Pull other environments' artifacts, forge acks, call the runtime as the host     |
| AC8  | Noisy neighbor                                                               | §11            | Degrade other tenants by exhausting CPU, memory, storage or concurrency          |
| AC9  | Malicious end user inside a legitimate tenant                                | added          | Bypass a guard through the direct API; forge supervisor approval                 |
| AC10 | Network attacker (between runtime and control plane, or at the object store) | added          | Tamper with or replay snapshots/artifacts                                        |
| AC11 | Compromised control plane or insider at our company                          | added          | Sign and push malicious snapshots; read vendor source                            |
| AC12 | Prompt injection through authoring inputs                                    | added (§15 AI) | Make the model emit malicious code or call tools outside its scope               |
| AC13 | Holder of a leaked vendor CI token                                           | added          | Upload contracts, start runs, probe installations                                |
| AC14 | Supply-chain attacker on our published SDKs                                  | added          | Ship malicious `@eachform/*` code into host backends and browsers                |
| AC15 | AI provider (data handling)                                                  | added          | Retains or leaks vendor contracts and source sent in prompts                     |

## 5. STRIDE per plane

Threat IDs are used in the traceability table. "Controls" refers to [§6](#6-required-controls).

### 5.1 Browser and host integration (TB1, host side of TB2)

| ID    | STRIDE | Threat                                                                                   | Actors   | Controls |
| ----- | ------ | ---------------------------------------------------------------------------------------- | -------- | -------- |
| T-B1  | S      | Browser supplies `tenantId`/actor in slot context or action payload, and it is trusted   | AC1, AC9 | C1       |
| T-B2  | T      | Slot context changed to reference another tenant's job or record                         | AC1, AC9 | C1, C2   |
| T-B3  | R      | End user disputes an action triggered from feature UI                                    | AC9      | C14      |
| T-B4  | I      | Runtime or admin credentials end up in the browser bundle                                | AC1      | C3       |
| T-B5  | I      | Feature UI runs script and reads DOM, cookies or session, or exfiltrates data            | AC2, AC3 | C4       |
| T-B6  | I      | A resource returns fields outside its declared output schema                             | AC2      | C5       |
| T-B7  | D      | Invalid or huge UI tree breaks the host page                                             | AC5      | C4, C6   |
| T-B8  | E      | Direct API, mobile or batch call skips the guard (only the button was disabled)          | AC9      | C7       |
| T-B9  | E      | Cross-site request triggers a feature action                                             | AC9      | C8       |
| T-B10 | E      | Feature UI triggers a non-allowlisted action or an arbitrary URL through a generic proxy | AC2, AC3 | C2, C9   |
| T-B11 | E      | Compromised `@eachform/*` package runs in the host backend or browser                    | AC14     | C26      |

### 5.2 Data plane: runtime, sandbox and feature storage (TB2–TB5)

| ID    | STRIDE | Threat                                                                                                | Actors   | Controls |
| ----- | ------ | ----------------------------------------------------------------------------------------------------- | -------- | -------- |
| T-D1  | S      | Another process on the private network calls the runtime as if it were the host                       | AC7      | C10      |
| T-D2  | S      | Captured host→runtime request is replayed                                                             | AC7      | C10      |
| T-D3  | T      | Guest escapes the WASM sandbox or reaches host memory                                                 | AC2      | C11, C12 |
| T-D4  | T      | Artifact in the local cache is changed on disk                                                        | AC5      | C15      |
| T-D5  | T      | Feature writes records into another tenant's or feature's namespace                                   | AC1, AC2 | C13      |
| T-D6  | R      | Guard decision cannot be traced to a generation, digest and reason                                    | AC3      | C14      |
| T-D7  | I      | Cross-tenant read through storage, cache or artifact routing                                          | AC1, AC2 | C13      |
| T-D8  | I      | Guest reads fs, env, network, clock or randomness                                                     | AC2      | C11      |
| T-D9  | I      | Errors or logs leak business data or secrets                                                          | AC2      | C24      |
| T-D10 | D      | Infinite loop, memory flood or oversize input/output                                                  | AC2, AC5 | C12      |
| T-D11 | D      | Too many guards on one hook, or too many concurrent evaluations                                       | AC3, AC8 | C12, C16 |
| T-D12 | D      | One tenant exhausts runtime CPU, memory, storage or concurrency                                       | AC8      | C16      |
| T-D13 | E      | Tenant or actor supplied by guest code is treated as trusted                                          | AC2      | C1       |
| T-D14 | E      | Guard result lets through an operation the host denied                                                | AC2, AC3 | C17      |
| T-D15 | E      | Trap, timeout or invalid output on a required guard ends up as "allowed"                              | AC2, AC5 | C18      |
| T-D16 | E      | Unknown or empty install state on cold start is read as "no features", so a required guard is skipped | AC6      | C18, C21 |
| T-D17 | T      | Mutable guest state carries over between calls or tenants                                             | AC2      | C12      |

### 5.3 Artifact sync: runtime ↔ control plane and object store (TB4, TB7)

| ID   | STRIDE | Threat                                                                       | Actors    | Controls          |
| ---- | ------ | ---------------------------------------------------------------------------- | --------- | ----------------- |
| T-S1 | S      | Attacker serves forged snapshots or artifacts to the runtime                 | AC10      | C15, C19          |
| T-S2 | T      | Older valid snapshot replayed, or a stale mirror is served                   | AC6, AC10 | C20               |
| T-S3 | T      | Snapshot for another environment is accepted                                 | AC10, AC7 | C20               |
| T-S4 | T      | Partial download or missing artifact leaves the runtime half-activated       | AC5, AC10 | C21               |
| T-S5 | R      | Control plane shows a desired state the runtime is not actually running      | AC6       | C22               |
| T-S6 | I      | Runtime credentials download other environments' or organizations' artifacts | AC7       | C23               |
| T-S7 | D      | Control plane outage stops guarded operations                                | —         | C21, C25          |
| T-S8 | D/E    | Runtime keeps running revoked code while offline                             | AC6       | C25 (residual R1) |
| T-S9 | E      | Compromised runtime credentials forge acks or change desired state           | AC7       | C23               |

### 5.4 Control plane: management app, queue, control DB (TB9, TB10)

| ID    | STRIDE | Threat                                                                      | Actors    | Controls |
| ----- | ------ | --------------------------------------------------------------------------- | --------- | -------- |
| T-C1  | S      | Vendor engineer account takeover                                            | AC3       | C27      |
| T-C2  | S      | Leaked CI token used beyond its scope                                       | AC13      | C23      |
| T-C3  | T      | Published artifact or version changed after approval                        | AC3, AC11 | C28      |
| T-C4  | T      | Approval applied to a different digest, test set or grant set than reviewed | AC3       | C28      |
| T-C5  | R      | Publisher disputes approving or installing a release                        | AC3       | C14      |
| T-C6  | I      | Cross-organization access by guessing or swapping IDs                       | AC1, AC3  | C29      |
| T-C7  | I      | Secrets embedded in artifacts, contracts or logs                            | AC3, AC2  | C24      |
| T-C8  | D      | Build or compatibility-run flooding fills the queue                         | AC13, AC3 | C30      |
| T-C9  | E      | Author approves own feature or expands grants without approval              | AC3       | C27, C31 |
| T-C10 | E      | Feature declares and receives permissions it should not have                | AC2, AC3  | C2, C31  |
| T-C11 | E      | Signing key stolen; attacker signs arbitrary snapshots                      | AC11      | C19      |
| T-C12 | E      | Incompatible required feature ships because CI was overridden or stale      | AC3       | C32      |

### 5.5 Build plane and AI authoring (TB6, TB8)

| ID    | STRIDE | Threat                                                                             | Actors    | Controls |
| ----- | ------ | ---------------------------------------------------------------------------------- | --------- | -------- |
| T-P1  | S      | Build worker uses control-plane or production credentials                          | AC4       | C33      |
| T-P2  | T      | Dependency or install script runs at build time and poisons output                 | AC4       | C34      |
| T-P3  | T      | Build output in the object store changed before signing                            | AC4, AC10 | C28, C15 |
| T-P4  | R      | Artifact provenance (source, toolchain, builder) unknown                           | AC4       | C35      |
| T-P5  | I      | Build exfiltrates source or secrets over the network                               | AC4, AC2  | C33      |
| T-P6  | I      | Live tenant records or secrets sent to the AI provider                             | AC15      | C36      |
| T-P7  | D      | Compile bombs or oversized sources exhaust the worker                              | AC2, AC4  | C30, C33 |
| T-P8  | E      | Escape from the build sandbox to the host machine                                  | AC4, AC2  | C33      |
| T-P9  | E      | Prompt injection makes the model call tools outside the authoring scope or publish | AC12      | C37      |
| T-P10 | E      | Model generates code that weakens a guard or reaches for undeclared capabilities   | AC2, AC12 | C31, C38 |
| T-P11 | E      | Model invents a host action or hook that does not exist                            | AC2       | C38      |

## 6. Required controls

| ID  | Control                                                                                                                                                       | Spec           |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| C1  | Tenant and actor come only from the verified host session through `resolveContext`. Guest- or browser-supplied identity is never trusted.                     | §4.3, §11      |
| C2  | Grant intersection: vendor policy × installation scopes × host actor privileges. Denied by default. A feature cannot authorize itself.                        | §4.5, §11      |
| C3  | No runtime/admin credentials in client bundles. The browser talks only to a same-origin host route.                                                           | §4.3, §15      |
| C4  | Declarative UI only. No eval/HTML/CSS/JS/iframes. Validated on the server and the client. Node, depth and size limits.                                        | §5.5, ADR-0007 |
| C5  | Every resource, action and guard input/output is validated against its declared schema on both sides.                                                         | §4.5, §8       |
| C6  | Error boundary per slot with a diagnostic id. A missing feature renders nothing.                                                                              | §4.3           |
| C7  | Guard runs inside the host's authoritative mutation service, under the host transaction.                                                                      | §4.3, §12      |
| C8  | CSRF protection and host-side authorization on feature action routes. Idempotency keys where needed.                                                          | §4.5, §11      |
| C9  | Exact allowlisted action/resource ids. No generic proxy, no arbitrary URL invocation.                                                                         | §4.5, §8       |
| C10 | Runtime authenticates the host caller (private network plus short-lived signed requests or mTLS) with anti-replay.                                            | §8             |
| C11 | WASM sandbox with no WASI or host imports beyond the guard ABI.                                                                                               | §5.3           |
| C12 | Hard limits on wall time, instructions/fuel, memory, input (64 KiB), output (16 KiB) and instance count. Fresh instance state per call.                       | §5.3, §11      |
| C13 | Storage keys include app, environment, tenant, feature and collection, enforced in every query and in DB policy where practical. Separate runtime DB role.    | §5.4, §7       |
| C14 | Append-only audit for control-plane changes and host actions. Guard decision logs carry trace id, generation, feature digest and reason codes.                | §6, §11        |
| C15 | Digest verification of every artifact at download and at load.                                                                                                | §5.1, §10      |
| C16 | Per-tenant quotas and concurrency limits. Cap on guards per hook.                                                                                             | §5.3, §11      |
| C17 | Host checks run first. Guards can only deny. Deny wins.                                                                                                       | §5.2, ADR-0006 |
| C18 | Fail closed: `unavailable` on a required guard is a denial. Unknown install state is never read as "no features".                                             | §4.3, §5.2     |
| C19 | Snapshots and artifacts signed with rotated keys. Pinned trust root in the runtime. Keys kept apart from the web process.                                     | §10, §11       |
| C20 | Environment binding and strictly increasing generation. Lower generations are rejected.                                                                       | §10            |
| C21 | Staged, atomic activation. Last-known-good on failure. State persisted across restart.                                                                        | §3, §10        |
| C22 | Runtime acks active generation and errors. UI shows desired vs actual.                                                                                        | §3, §6         |
| C23 | Credentials scoped per environment and operation. Stored hashed. Expiring and revocable. Runtime credentials are read and ack only.                           | §7, §8         |
| C24 | Safe errors and structured logs with ids and timings, not raw business data. No secrets in artifacts.                                                         | §5.1, §11      |
| C25 | 24h signed lease (configurable). After expiry required guards fail closed. Host-local kill switch.                                                            | §10, ADR-0008  |
| C26 | Our SDK packages: exact pins, lockfiles, minimal dependencies, provenance when published.                                                                     | §9, §11        |
| C27 | Vendor auth, roles (owner, author, publisher, viewer) and publisher separation where policy requires it.                                                      | §6             |
| C28 | Immutable published artifacts. Approval bound to exact digest, tests and grants. Control plane recomputes the digest before signing.                          | §5.1, §8, §9   |
| C29 | Every route and policy checks org/app/environment ownership. User-supplied ids alone are never enough.                                                        | §6             |
| C30 | Limits per draft on builds, model calls, time, cost and retries. Queue rate limits.                                                                           | §9             |
| C31 | Vendor approval required for install and for any permission expansion. No autonomous AI publication.                                                          | §6, §9         |
| C32 | CI gate fails on incompatible, unknown or stale results for required features. No automatic override for safety-critical guards.                              | §10            |
| C33 | Disposable, isolated build workers: no network, no production secrets, read-only toolchain, resource quotas.                                                  | §3, §9, §11    |
| C34 | Fixed dependencies, no install scripts (`allowBuilds: {}`), cargo-deny/advisory checks.                                                                       | §9, ADR-0009   |
| C35 | Provenance (source digest, toolchain versions, build run) recorded in the artifact.                                                                           | §5.1           |
| C36 | AI receives contracts, schemas and synthetic fixtures only. No live customer records.                                                                         | §5.4, §9       |
| C37 | Model tools are structured and allowlisted. No shell, network or publish tool.                                                                                | §9, §15        |
| C38 | Generated code goes through the same validation, sandbox, fixture tests and human review as handwritten code. Missing primitives are reported as unsupported. | §9             |

## 7. Traceability

All rows are **planned**. Test names are proposals. Later phases fill in the real test path and
change the status to `passing`, `failing` or `accepted risk`.

| Threat           | Control(s) | Test that will prove it                                                                                          | Phase / WP                            | Status  |
| ---------------- | ---------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------- |
| T-B1, T-D13      | C1         | e2e: forged `tenantId` in slot context/action body is ignored; envelope comes from session                       | Phase 1 integration                   | planned |
| T-B2             | C1, C2     | e2e: tenant A user requests tenant B job via slot → 403/empty                                                    | Phase 1/2                             | planned |
| T-B3, T-C5       | C14        | Audit event written with actor, scope, previous/new state and trace id                                           | Phase 2/3                             | planned |
| T-B4             | C3         | SDK test: built client bundle contains no runtime URL/secret env values                                          | Phase 1 react-sdk                     | planned |
| T-B5             | C4         | Renderer hostile-input suite (script-like props, `javascript:` URLs, unknown components)                         | Phase 2 renderer                      | planned |
| T-B6             | C5         | SDK test: resource output with extra/invalid fields rejected                                                     | Phase 1 server-sdk                    | planned |
| T-B7             | C4, C6     | Renderer test: deep/huge tree → error boundary with diagnostic id, host page still usable                        | Phase 2 renderer                      | planned |
| T-B8             | C7         | e2e: direct API completion of tenant A commercial job without evidence → denied                                  | Phase 1 integration                   | planned |
| T-B9             | C8         | e2e: cross-origin action POST without CSRF token rejected                                                        | Phase 2                               | planned |
| T-B10            | C2, C9     | e2e: UI tree referencing a non-allowlisted action fails validation; no proxy route exists                        | Phase 2                               | planned |
| T-B11            | C26        | Release checklist: provenance and dependency review before first publish                                         | Phase 6 hardening                     | planned |
| T-D1, T-D2       | C10        | Runtime API tests: unauthenticated, expired, replayed, wrong-environment requests rejected                       | Phase 2 runtime API                   | planned |
| T-D3             | C11, C12   | WP-B matrix plus WP-B-R independent review attempting escape                                                     | Phase 0 WP-B / WP-B-R                 | planned |
| T-D4             | C15        | Runtime test: corrupted cached artifact refused at load                                                          | Phase 3 sync                          | planned |
| T-D5, T-D7       | C13        | Cross-tenant suite over every storage path, cache and artifact routing                                           | Phase 2 hostile suite                 | planned |
| T-D6             | C14        | Decision log test: generation, digest, reason codes and trace id present                                         | Phase 2                               | planned |
| T-D8             | C11        | WP-B matrix: forbidden import (fs/net/clock/random) fails at instantiation or call                               | Phase 0 WP-B                          | planned |
| T-D9, T-C7       | C24        | Log/error redaction tests; artifact secret scan in build                                                         | Phase 2/3                             | planned |
| T-D10            | C12        | WP-B matrix: infinite loop → timeout; memory flood → limit; >64 KiB input, >16 KiB output rejected               | Phase 0 WP-B                          | planned |
| T-D11            | C12, C16   | Runtime test: guard count cap; WP-B concurrent execution test                                                    | Phase 0 WP-B / Phase 2                | planned |
| T-D12            | C16        | Noisy-neighbor load test: tenant A saturating does not breach tenant B latency budget                            | Phase 6 perf                          | planned |
| T-D14            | C17        | e2e: host denies, guard allows → denied; two guards, one denies → denied                                         | Phase 1/2                             | planned |
| T-D15            | C18        | WP-B matrix: trap/invalid output → `unavailable`; host SDK maps it to deny for required                          | Phase 0 WP-B / Phase 1                | planned |
| T-D16            | C18, C21   | Cold start with no snapshot → required guard denies; slot renders nothing                                        | Phase 3 sync                          | planned |
| T-D17            | C12        | WP-B matrix: no state leaks between instances or tenants; determinism over 1k calls                              | Phase 0 WP-B                          | planned |
| T-S1, T-C11      | C15, C19   | Sync test: invalid signature / unknown key id rejected; key rotation overlap test                                | Phase 3 signing                       | planned |
| T-S2             | C20        | Sync test: lower-generation snapshot rejected (replay)                                                           | Phase 3 sync                          | planned |
| T-S3             | C20        | Sync test: snapshot bound to another environment rejected                                                        | Phase 3 sync                          | planned |
| T-S4             | C21        | Sync test: partial download / missing artifact keeps last-known-good; activation atomic                          | Phase 3 sync                          | planned |
| T-S5             | C22        | Ack test: management shows desired vs actual; failed activation visible                                          | Phase 3                               | planned |
| T-S6, T-S9, T-C2 | C23        | Credential scope tests: runtime token cannot read other env, cannot write desired state; CI token cannot approve | Phase 3                               | planned |
| T-S7             | C21, C25   | e2e: management down within lease → guards keep working                                                          | Phase 3 outage                        | planned |
| T-S8             | C25        | e2e: expired lease → required guard denies, UI hidden; local kill switch works offline                           | Phase 3 outage                        | planned |
| T-C1, T-C9       | C27        | Management auth and role tests; author cannot approve where policy requires a publisher                          | Phase 0 WP-A (auth smoke) / Phase 3   | planned |
| T-C3, T-C4, T-P3 | C28        | Immutable version test; approval of digest X cannot publish digest Y; digest recomputed before signing           | Phase 3 registry                      | planned |
| T-C6             | C29        | Policy test: cross-org access denied for every route                                                             | Phase 0 WP-A (policy smoke) / Phase 3 | planned |
| T-C8, T-P7       | C30        | Queue/build limit tests: retries bounded, oversize source rejected, build timeout                                | Phase 3 build                         | planned |
| T-C10            | C2, C31    | Grant-expansion test: new permission requires re-approval                                                        | Phase 3                               | planned |
| T-C12            | C32        | CI tool exits nonzero on incompatible/unknown/stale; no override for safety-critical guard                       | Phase 4 CI gate                       | planned |
| T-P1, T-P5, T-P8 | C33        | Build worker isolation test: no network egress, no prod env vars, read-only toolchain                            | Phase 3 build                         | planned |
| T-P2             | C34        | Build with a dependency that has an install script → script not run; cargo-deny in CI                            | Phase 0 Wave 0 (config) / Phase 3     | planned |
| T-P4             | C35        | Artifact contains source digest, toolchain versions and build run id                                             | Phase 3 build                         | planned |
| T-P6             | C36        | AI adapter test: prompt payload contains only contract/synthetic data (fake provider)                            | Phase 5 AI                            | planned |
| T-P9             | C37        | Prompt-injection fixtures; tool interface has no publish/shell/network tool                                      | Phase 5 AI                            | planned |
| T-P10, T-P11     | C31, C38   | Permission-escalation and unsupported-request tests with fake provider                                           | Phase 5 AI                            | planned |

## 8. Accepted residual risks

These risks are known and accepted for the prototype, with the stated bounds. Each one needs an
explicit decision again before a production pilot.

| ID  | Risk                                                                                                                                                         | Bound / mitigation                                                                                            | Spec      |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- | --------- |
| R1  | **Offline revocation lag.** An offline runtime keeps running a revoked or bad feature until it reconnects or the lease expires.                              | Lease (24h default, configurable); host-local kill switch; rollback as new generation once reachable          | §10, §18  |
| R2  | **Cross-store races.** Evidence in feature storage (runtime DB) is outside the host transaction, so it can change between snapshot and commit.               | Guards use host-verified immutable evidence/approval records only; remaining races documented per integration | §4.3, §18 |
| R3  | **Lease-expiry outage.** A control-plane outage longer than the lease makes required guards deny everywhere.                                                 | Vendors choose lease length; status page and alerts on stale snapshots                                        | §10       |
| R4  | **Compatibility is evidence, not proof.** Tests and schema diffs cannot prove all business behavior or feature combinations.                                 | Unknown = review required; fixtures for enabled combinations; v0 composition is deny-wins only                | §2, §10   |
| R5  | **Host operator is trusted.** Clock, network, runtime config and kill switch are under host control.                                                         | Out of scope by assumption 1; kill-switch use is audited and reported in `ack`                                | §2        |
| R6  | **Wrong guard logic from a trusted author.** A guard that wrongly allows only falls back to baseline host behavior. A guard that wrongly denies blocks work. | Guards can only restrict (C17); fixtures and review; disable/rollback path                                    | §5.2      |
| R7  | **Prototype status.** No external security review has been done.                                                                                             | No production deployment before the §11 gate                                                                  | §11       |

## 9. Open questions

1. **Host ↔ runtime authentication:** signed requests or mTLS, and how keys are provisioned per
   deployment (§8 leaves both open).
2. **Trust root distribution and key rotation:** how the runtime gets and rotates the snapshot
   signing public keys, and how a compromised signing key is revoked when runtimes are offline.
3. **Where "required" is defined:** on the hook contract (`failurePolicy`), on the installation,
   or on the feature. The spec uses "required guard" without saying which one decides.
4. **Storage after lease expiry:** whether feature storage reads and writes stay allowed for an
   installation whose lease has expired.
5. **Runtime DB operations in customer deployments:** who operates, backs up and restores it, and
   what data-retention and deletion policy applies (§11).
6. **Publisher separation:** whether a solo vendor engineer may author and publish the same
   feature, and under which policy.
