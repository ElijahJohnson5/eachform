# Adaptive software platform
## Greenfield product and engineering specification
**Revision 0.1 — December 2, 2026**  
**Audience:** founder, engineers and coding agents  
**Project name:** intentionally undecided

## 1. Mission and product thesis

Enable B2B SaaS vendors to deliver, operate and evolve customer-specific functionality without customer-specific forks or permanent one-off branches in their core product. One shared product can support many independently versioned feature installations. This is a new project, not an evolution of Hatchset. Do not import its architecture or code.

The product is infrastructure for mass-customized software, not an app builder, embedded analytics product, or generic multi-repository editor. Its distinctive hypothesis is that a **feature** combining native UI, persistent tenant-scoped data, and bounded changes to existing business behavior can be delivered and maintained more economically than bespoke development. Long-term value comes from lifecycle management, not AI generation alone. This is a hypothesis, not a validated competitive moat.

Initial buyer: engineering lead or founder of a vertical B2B SaaS with recurring customer-specific requests and an implementation team. Initial author: trusted vendor engineer or implementation specialist, not untrusted end customers. End users consume published features in their existing app. Later, delegated tenant admins may request and approve features under vendor policy.

### Breakthrough demonstration

1. Integrate a small existing field-service SaaS with one React slot, one resource, one action, and one blocking hook.
2. Generate an installation-compliance feature for tenant A: a native inspection panel, persistent checklist and evidence references, supervisor approval and a completion guard. Tenant B retains ordinary behavior.
3. Test, review and publish the feature. Show attempts blocked through the actual host backend, including direct API calls; not merely a disabled button.
4. Change the host contract in a branch. CI identifies affected installations, runs compatibility tests and blocks an incompatible release. Repair and revalidate the feature.
5. Disable or roll back the feature code without deleting its stored records. Demonstrate isolation and continued execution while management is offline.
6. Repeat the integration in a second independently structured application. Measure integration and review effort.

## 2. Non-negotiable product requirements

- **Integration is the product.** A vendor must be able to expose one page or operation incrementally. No database migration into our platform, auth replacement, app rewrite, Rust installation in the host app, or mandatory access to its repository.
- **Host sovereignty.** The host owns identity, authorization, business invariants, authoritative records and transaction commit. Extensions cannot bypass or grant host permissions. They only see explicitly exposed, validated contracts.
- **One feature lifecycle.** UI, storage schema, logic, contracts, permissions, tests and source are bundled together as immutable revisions. Per-tenant installations select a revision.
- **Native UI.** Render through the host's approved component mappings and tokens, not a visually unrelated dashboard. No arbitrary DOM access or scripts in v0.
- **Deterministic production.** AI is an authoring tool, never a required step for a live business operation.
- **Local data plane.** No synchronous call to our hosted control plane for normal execution. Production artifacts are signed, locally cached and pinned per operation; revocation semantics are explicit.
- **Least privilege and isolation.** Generated code and build inputs are untrusted even when created by trusted authors.
- **Portable by design.** Export source, manifests, artifacts and tests. Open SDK/protocol; no assumption of framework or language parity beyond initial TypeScript host support.
- **Honest compatibility.** Tests and schemas provide evidence, not proof of all possible business behavior. Unknowns and unsupported requests must be visible and block publication where required.

## 3. Scope and architecture decisions

### Locked stack

| Area | Decision |
|---|---|
| Management | Official Laravel Rust, Axum/Tokio underneath; use framework conventions and bundled agent skills |
| Management UI | Inertia + React + TypeScript, Tailwind, shadcn/ui; no separate Next.js server |
| Persistence | PostgreSQL, Laravel Rust models/migrations; explicit transactional constraints |
| Asynchronous work | Laravel Rust database queues initially; persistent state machines; durable workflows only after verification |
| Artifact storage | S3-compatible storage; MinIO or equivalent locally |
| Host SDK | TypeScript, Node-first; React adapter; no Laravel dependency |
| Protocol | Versioned JSON Schema (pin dialect, initially 2020-12); generated TS/Rust types plus cross-language fixtures |
| Execution | Separate Rust runtime service, customer-adjacent; evaluate Extism/Wasmtime in Phase 0 |
| UI | Declarative typed component tree and expression/binding subset; host renderers |
| Authoring | TypeScript source for bounded logic, manifest and UI definitions; AI provider adapter |
| Local dev | Docker Compose, Cargo workspace, pnpm workspace, pinned tools/lockfiles |

Laravel Rust is beta as of Dec 1, 2026. Verify scaffolding, Postgres migration and transactions, authorization, queues/retries, Inertia, storage and test support in Phase 0. Prefer framework functionality rather than assembling duplicates. Isolate domain rules and protocol from framework-specific code; do not invent framework APIs. Use checked-in official docs/agent skills and actual compiler feedback. If a beta capability is unusable, document the issue and use a narrow adapter rather than silently replacing the chosen backend. No automatic adoption of untested beta upgrades.

### Topology

- **Control plane:** vendor login, application/environment registration, contract snapshots, feature source, build/test orchestration, approvals, signed artifacts, installation desired state, compatibility reports and audit.
- **Build plane:** isolated disposable workers compile and validate untrusted source; separate credentials, network and resource quotas. Never compile untrusted code inside the web process.
- **Data plane:** host SDK and local Rust runtime evaluate features, resolve local install snapshots and serve feature storage. Deployment target for MVP is Docker sidecar on a private network adjacent to the host; no direct public runtime endpoint. The host mediates UI requests and resource/action access. Runtime is framework independent.
- **Artifact synchronization:** control plane produces signed installation snapshots referencing content-addressed artifacts. Runtime fetches, verifies, stages and atomically activates snapshots. Last-known-good remains on failure. Runtime acknowledges active versions; UI distinguishes desired vs actual state.

Avoid microservice proliferation: one Laravel application + its queue worker, one isolated build worker, one reusable runtime binary. Separate databases or scoped database credentials for control plane and runtime storage. No Redis/Kubernetes requirement in v0.

## 4. Integration surface — highest priority

### 4.1 Developer journey

The ideal initial integration is three steps: install SDK, register a small contract, insert a slot or a hook. Provide copy-paste examples, a guided setup, a CLI and an integration diagnostics page. A developer may adopt UI only, hooks only, or both. Do not require complete schema/action inventory before first value.

Proposed commands (API and names are illustrative, not yet implemented; use provisional package scope):

```sh
pnpm add @adaptive/server @adaptive/react
pnpm dlx @adaptive/cli init
pnpm adaptive dev
pnpm adaptive contracts export
pnpm adaptive contracts check --candidate ./contracts.json
```

`init` scaffolds an integration file and a sample slot; never silently modifies business operations. `dev` starts or connects to a local runtime, loads sample features, produces a local manifest and validates wiring without cloud credentials. `contracts export` emits canonical schemas and stable digest; `check` compares candidates with the last published environment contract. Provide an optional upload step and CI example with scoped token. Avoid opaque project auto-discovery or mandatory GitHub installation. If auto-generated contract definitions are later offered, developers must approve them explicitly.

A host developer registers application/environment credentials on the management page, syncs a contract, installs a sample feature for a development tenant, and sees it live. A local mock mode allows SDK experimentation before signup. Cloud setup must clearly explain where code/data travels.

### 4.2 Five primitives

| Primitive | Purpose | Example |
|---|---|---|
| Slot | Named place in host UI; typed context | `job.details.sidebar` |
| Resource | Approved typed data query, not direct DB access | `jobs.get`, `users.listSupervisors` |
| Action | Typed approved operation; host authorization and audit | `jobs.complete`, `jobs.requestApproval` |
| Hook | Bounded extension point inside a host operation | `job.beforeComplete` |
| Feature | Versioned bundle of UI/data/logic/tests | `installation-compliance` |

Add event handlers and transformation hooks later. MVP supports read-only query resources, explicit user-triggered host actions and pure synchronous validation hooks. Do not expose arbitrary mutation APIs or make every host event extensible.

### 4.3 Example integration

Proposed ergonomic API; implement and revise based on the spike rather than treating these examples as existing library methods.

```ts
// adaptive.ts — server-only
export const adaptive = createAdaptiveServer({
  appId: process.env.ADAPTIVE_APP_ID!,
  environment: 'production',
  runtimeUrl: process.env.ADAPTIVE_RUNTIME_URL!,
  // derive these from trusted server session, never browser inputs
  resolveContext: async (request) => getVerifiedHostContext(request),
});

adaptive.resource('jobs.get', {
  version: '1.0.0', input: JobIdSchema, output: JobViewSchema,
  authorize: ({ actor, input }) => canReadJob(actor, input.jobId),
  resolve: ({ tenantId, input }) => getTenantJob(tenantId, input.jobId),
});

adaptive.hook('job.beforeComplete', {
  version: '1.0.0', input: CompletionContextSchema,
  output: GuardResultSchema, mode: 'guard', failurePolicy: 'deny',
  deadlineMs: 100,
});
```

Runtime settings and grant policies are controlled by server-side configuration. Schema definitions should support existing Zod-based TypeScript apps through conversion with explicit warnings for unsupported constructs (refinements, transforms, non-JSON types). Also accept raw JSON Schema. Contracts are transport-safe; implementation details and secrets are never exported.

```tsx
// existing job details page — uses host-provided components
<AdaptiveProvider client={adaptiveBrowserClient} components={hostComponents}>
  <ExistingJobDetails job={job} />
  <FeatureSlot name="job.details.sidebar" context={{ jobId: job.id }} />
</AdaptiveProvider>
```

The browser client talks only to a same-origin host route, using the host's session. Slot context is a hint, not an authorization credential. Host server resolves canonical tenant, actor and job. Do not ship runtime/admin credentials to browser. If no feature exists the slot renders nothing; core page remains usable. An error boundary isolates invalid UI trees and surfaces diagnostic IDs.

```ts
// existing authoritative complete-job service (pseudo-code)
return db.transaction(async tx => {
  const job = await loadAndLockJob(tx, actor.tenantId, jobId);
  await assertCanComplete(actor, job);
  const evidence = await readVerifiedEvidenceForJob(job, actor);
  const decision = await adaptive.evaluateGuard('job.beforeComplete', {
    job: toCompletionView(job), evidence, actor: toActorView(actor)
  }, { context: trustedContext(actor), deadlineMs: 100 });
  if (!decision.allowed) throw new BusinessRuleError(decision.reasons);
  return markComplete(tx, job);
});
```

This hook must be on the authoritative mutation path, including API/mobile/batch callers. Do not require the vendor to rewrite its action router. Host handles race conditions, locked state, revalidation and transaction boundaries. For evidence outside the host transaction, use host-verified immutable approval/evidence records or revision checks coordinated with the host; explicitly document any remaining cross-store race. Reference demo must avoid relying on mutable unverified remote approval flags. A pure guard has no resource calls, actions, networking, storage access or side effects during execution. The host constructs its input snapshot before evaluation. If the guard is absent, existing host logic runs; if required guard state cannot be verified, fail closed. Never equate unavailable registry with no installed feature.

### 4.4 Integration tiers and budgets

| Tier | What host exposes | Target for fresh developer (excluding existing business logic changes) |
|---|---|---|
| 0 | SDK init, local sample | 10 minutes |
| 1 | One slot and read resource | 30 minutes |
| 2 | One action and persisted feature form | 1–2 hours |
| 3 | One authoritative blocking hook with fixtures | Under half a day |
| Pilot | First meaningful integrated feature | Under one engineer-day for a limited surface |

These are experimental targets, not measured results. Measure active engineering time, elapsed time, setup errors, files touched and lines of product-specific glue (aspirational under 100 handwritten lines for one slot/read resource/guard excluding host logic and component adapters). Have an external developer follow documentation without coaching. If integration fails, prioritize SDK/DX work over new functionality.

### 4.5 Host contract registry and diagnostics

Contract bundle: `protocolVersion`, application/environment, named/versioned slots, resources, actions, hooks, JSON schemas, semantic descriptions, permissions and component catalog. Export canonical JSON with digest. Validate unique names, versions and schema size/depth. Display registered contracts, last seen digest, runtime connection, installed features, required scopes, missing primitives, sample payloads and error traces. Never auto-expose secrets or raw database schemas. A schema digest detects change, not whether a change is compatible.

Capabilities must use explicit grants at app/environment/feature-installation level and intersection with actor privileges. A feature cannot authorize itself. Every callable resource/action uses exact allowlisted ID and validated inputs/outputs. Action calls require host-side user authorization, CSRF where appropriate, tenant scope, idempotency keys when needed, and audit. No anonymous generic proxy or arbitrary URL invocation.

## 5. Feature model and runtime

### 5.1 Bundle format

```yaml
protocol: 1
id: installation-compliance
version: 1.0.0
requires:
  slots: { job.details.sidebar: '^1.0.0' }
  resources: { jobs.get: '^1.0.0' }
  actions: { jobs.recordInspection: '^1.0.0' }
  hooks: { job.beforeComplete: '^1.0.0' }
permissions:
  - jobs.read
  - inspections.write
ui: ui/inspection-panel.json
logic:
  job.beforeComplete: hooks/before-complete.wasm
storage: storage/inspections.schema.json
tests: tests/acceptance.json
```

Actual wire representation is canonical JSON; YAML is optional authoring convenience. Bundle includes source, compiled module, schema, UI tree, declared required capabilities, acceptance fixtures, provenance, content digest and build/test report. Immutable artifact, mutable draft; signatures issued only after approved build and policy checks. No secret material in artifacts. Installation references digest, not a mutable version label.

### 5.2 Hooks and composition

V0 hook is a pure guard: input JSON -> `{allowed: boolean, reasonCode?, message?}`. Host invariant runs first. All enabled guards must allow (deny wins). Sort by stable feature identifier for reproducibility; aggregate bounded reasons. Pin installation generation for entire request. Reject unknown hook contracts and invalid outputs. A trap, timeout or invalid output on a required guard yields a typed unavailable/denied outcome; do not silently allow. No hook can authorize an operation the host denies. No arbitrary cross-feature dependencies or output overriding in v0. Future pure transformations require explicit composition/conflict semantics and separate policies. Asynchronous events require outbox, retries, idempotency and dead letter handling; defer until after guard demo.

### 5.3 Sandbox spike

Evaluate Extism with JS/TS guest compilation and Rust host. Prove supported toolchain, input/output ABI, deterministic behavior, denial of filesystem/network/time/randomness where appropriate, memory ceilings, bounded input/output, enforceable wall-time and instruction budget or equivalent hard termination, isolation across instances, cancellation and concurrent execution. Disable unneeded WASI and host imports. Do not assume a library is secure by default or that a JS compiler supports all npm APIs. Use a narrow guest SDK and fixed compiler/toolchain. If Extism limits cannot meet the test matrix, evaluate direct Wasmtime or a constrained declarative guard interpreter as a documented fallback; do not ship arbitrary unrestricted JS. Recheck semantics after runtime upgrades.

Initial candidate performance budget: local warm evaluation p95 < 25 ms and p99 < 75 ms at 50 requests/sec on a named development machine, 100 ms total guard budget including IPC, bounded memory (initial 32–64 MiB per instance subject to compiler spike), 64 KiB input and 16 KiB output. Measure with cold starts, concurrency, hostile fixtures and multiple guards. Reject or cap excessive guard counts; precompile/cache verified modules; never reuse mutable guest state across tenants. Report actual numbers. Host network timeout and runtime deadline both enforced. Production pilot requires load and fault testing, not just a benchmark.

### 5.4 Feature data

Use runtime-owned tenant-scoped collection storage with JSON Schema validation and additive changes only. Record keys include app, environment, tenant, feature namespace, collection and record ID; enforce at every query and DB policy where practical. Typed operations: get/list/create/update with bounded query/page, optimistic version, actor context and explicit grant; no raw SQL. Use indexes for scope and known fields, avoid arbitrary query builder. Persist across feature revisions; rollback code does not roll back data. Backward-compatible schemas must be tested against prior records. No raw binary photo storage in MVP; use host-owned evidence references. For critical approval state, reference host authoritative records or implement explicit host synchronization/consistency; extension-owned drafts alone cannot decide authority. No automatic destructive migrations, cross-tenant aggregation or customer-data ingestion into AI prompts.

### 5.5 UI protocol

Host maps a small catalog of semantic components: stack, grid, text, badge, alert, button, form, input, checkbox, select, list/table, key-value and approved attachment-reference control. Standard types and props, accessibility semantics, loading/error states, host theme/tokens. UI AST allows literals, restricted binding paths, simple conditions/repetition with limits and approved action triggers. No eval, arbitrary HTML/CSS, inline JS, arbitrary iframe, network or access to parent DOM/session. Validate node count/depth, bindings, component props, output size and action references server-side and client-side. Provide host defaults plus overriding adapters; visually compare reference app and custom panel. Accessibility and keyboard testing required.

## 6. Management application

Use Laravel Rust + Inertia React. Make management usable for an engineering-led design partner; not a full IDE.

- Applications / environments: app registration, scoped credentials, integration guide, contract sync, runtime status.
- Contracts: versions, diff, docs, fixtures, permissions and slots; copy-paste examples.
- Features: request, draft, source/diff, manifest, generated UI/logic, test cases, build diagnostics.
- Preview: isolated simulated host context and fixtures; preview never mutates live host data. Prefer shared renderer with production.
- Installations: tenant external IDs, environment, selected release, desired/active status, grants, disable and rollback. Use explicit tenant mapping; no blind auto-install.
- Releases: immutable builds, test evidence, approval, staged publication and revision history.
- Compatibility: candidate contract diff, affected features/installations, results, failures, unknowns, suggested changes, CI status.
- Audit: actor, action, scope, previous/new state, reason, time, trace IDs. Redact sensitive payloads.

Roles: organization owner, engineer/author, publisher, viewer; separately scoped service credentials. Every route/policy must verify organization/application/environment ownership; never use user-provided IDs alone. Preview and production environments isolated. Initial app can use simple roles, no complex enterprise IAM. Vendor approval required for install or permission expansion; no AI autonomous publication.

## 7. Data model (logical)

Use UUID/ULID IDs, timestamps, foreign keys, unique constraints and explicit ownership. All state transitions validated transactionally. Prefer typed domain enums. Suggested core tables:

| Table | Key data / constraints |
|---|---|
| organizations, users, memberships | membership unique org/user; role |
| applications, environments | org ownership; environment unique app/name |
| credentials | environment, scopes, hash, expiry, rotation/revocation |
| contract_snapshots | environment, digest, protocol, versioned schema JSON; immutable |
| features | app, slug; unique app/slug |
| feature_drafts | feature, revision, source refs, manifest, author |
| feature_versions | feature, semver, build digest, contract dependencies, immutable |
| build_runs, test_runs | state, input digest, worker lease/attempt, results, diagnostics |
| artifacts | digest, object key, size, signature metadata, provenance |
| external_tenants | app/environment/external ID unique |
| installations | environment/tenant/feature unique; desired & observed version/state, grants |
| deployment_snapshots | environment, generation, digest, signature, timestamps; immutable |
| runtime_instances | env, instance identity, active generation, heartbeat |
| compatibility_runs, compatibility_results | candidate digest, feature version, outcome, evidence |
| audit_events, outbox | actor/scope/action; append-only events and durable delivery |

Runtime store: collection schemas and records in separate database/schema with restricted credentials; local verified artifact and installation cache. Unique record scope includes environment and tenant. Use transactional outbox for durable state changes plus async distribution. Job idempotency key derives from immutable input digest and operation; duplicate delivery cannot publish twice. Artifact references pinned for active/rollback releases; garbage collection only after retention and reference checks.

## 8. API and protocol boundaries

Management routes primarily Inertia. Machine APIs versioned `/api/v1`; exact paths provisional. Scope tokens by environment and operation; store only hashed long-lived secrets. Runtime uses separate credentials from authors/CI. All requests include trace IDs and bounded payloads; no generic execution endpoint for untrusted browser callers.

| Endpoint | Use |
|---|---|
| `POST /contracts` | Register immutable candidate snapshot; no implicit promotion |
| `POST /compatibility-runs` | Start candidate check against active installation snapshot |
| `GET /compatibility-runs/{id}` | Poll result and required checks |
| `POST /features/{id}/builds` | Queue build of exact draft revision |
| `POST /builds/{id}/approve` | Approve exact digest/test/grant set |
| `POST /installations` | Set desired revision/grants after policy checks |
| `POST /installations/{id}/disable` | Publish updated desired state |
| `GET /runtime/snapshots/latest` | Retrieve signed generation via scoped auth/ETag |
| `GET /runtime/artifacts/{digest}` | Download authorized artifact; verify digest/signature locally |
| `POST /runtime/ack` | Report activation/error, active generation and runtime version |

Local runtime private API: `resolve-slot`, `evaluate-guard`, `read-records`, `write-record`, `health`. Validate authenticated host identity and context envelope; use loopback/private network + short-lived signed requests or mTLS depending deployment; enforce anti-replay where applicable. No arbitrary string execution. Host adapter resolves resource/actions in its own process; runtime does not call a broad remote resource proxy during pure guards. For UI requests the host validates feature installation and capability before calling its allowlisted handlers. Both sides validate transport schemas.

## 9. AI authoring and build pipeline

A feature request becomes an explicit proposal before code. Model gets contract descriptions, schemas, component catalog, synthetic fixtures and permitted SDK docs, not entire repo or live customer records by default. Provider adapter exposes structured tools: list contracts, read/write draft files, propose manifest/grants, validate schema, compile, preview, execute tests. No arbitrary shell or network from model tool interface. Build worker operates on an isolated copy and uses allowlisted tools; no production credentials. Restrict files and size; fixed dependencies and no install scripts. Separate control and data plane secrets from build jobs.

Flow: request -> classify supported vs unsupported -> proposed behavior, required primitives, permissions and acceptance criteria -> human review of scope -> generate source -> static validation -> sandboxed compile -> run fixtures and policy tests -> limited repair attempts -> draft preview/diff -> human approval -> immutable release -> staged install. Reject missing host capabilities and tell developer exactly what integration is needed; never hallucinate an action or hook. Do not generate new host endpoints automatically. Limit model calls, build time, cost and retries per draft. Store sanitized diagnostics and token/build cost. Re-run policy after code changes; approval tied to exact digest. Make manual authoring/import possible before AI integration so the runtime is testable independent of models.

## 10. Compatibility management and release safety

### Contract semantics

Pin protocol major version, contract versions and runtime compatibility. Semantic versions are declared claims, verified against actual schema snapshots. Conservative schema comparison: removed/renamed fields, required additions, narrowed enums, type/shape changes, removed operations/components, permission changes, modified hook semantics are flagged. Optional additive changes may pass structural checks subject to schema constraints. Semantic changes can occur without schema changes, so require explicit behavioral version notes, fixtures and CI execution against a candidate host adapter. Unknown schema relationships = review required. Do not promise universal automatic repair.

### CI flow

1. Host CI exports candidate contract bundle and provides versioned fixtures or an isolated test-host adapter; no prod data.
2. Control plane freezes active installation generation and computes dependency graph from manifest requirements plus grants/component versions.
3. Classify each feature revision as structurally compatible, incompatible, or unknown; group identical revisions where appropriate but account for tenant policy/configuration and feature combinations.
4. Run deterministic feature tests and host integration/acceptance tests. Candidate host integration tests must verify real operation semantics, not simply mocked JSON. Report missing fixture coverage separately.
5. Required gate fails for any affected required feature with failure/unknown; vendor chooses repair or explicit audited release exception under policy. No automatic override for safety-critical guard. Check installation generation before final approval; rerun if it changed.
6. Build repairs as new drafts; never mutate published artifacts. Reapprove changed grants and tests. Publish compatible feature versions in coordination with core rollout; keep old and new contract support during transition or use staged release plan. CI checks the exact digest/generation; avoid race between check and deploy.

First CI tool exits nonzero on incompatible/unknown required feature or stale run. Example GitHub Actions provided without requiring a GitHub App. Test one schema-breaking change and one semantic-only regression. Show affected customers and actionable diagnostics. Feature tests do not prove all combinations; v0 guard composition is deliberately simple and integration fixtures cover enabled combinations.

### Rollout, outage and rollback

Sign canonical snapshots and artifacts with rotated keys, verify digest/signature, environment binding and monotonically increasing generation. Enforce runtime-supported protocol. Atomic activation after all artifacts verified. A rollback is a *new* higher-generation snapshot pointing to an earlier compatible artifact, not acceptance of an old snapshot. Keep active and previous revisions locally. Runtime persists last acknowledged state across restart and reports status. No silent empty registry on cold start with unknown installation state.

Document revocation vs availability: an offline runtime cannot learn remote revocations immediately. Use signed snapshot validity window and host-local emergency deny/disable policy. Initial pilot target: last-known-good usable up to configurable 24 hours; after expiry required guards fail closed, noncritical UI hidden with diagnostics. Guard failure must not bypass policy. Disabling a required compliance feature is a privileged, audited operation that explicitly alters vendor policy; not an automatic failure fallback. Demonstrate outage within window, expired cache, missing artifact, invalid signature, replay and local kill switch. Data rollback is separate; never promise undo of historical business actions.

## 11. Security and operational release gates

Threat model: malicious tenant, malicious AI-generated code, compromised feature author, untrusted build dependency, malformed artifact, stale registry, compromised runtime credentials, noisy neighbor. Required controls:

- Tenant/actor derived from verified host session; no tenant supplied by generated code as trusted input. Cross-tenant isolation tests for every data path, including cache and artifact routing.
- Grant intersection: vendor policy × installation scopes × host actor privileges. No bypass of host authorization, no direct DB or network from guest. Explicit denied-by-default capabilities.
- Runtime limits on CPU/time/memory/input/output/instances/concurrency; process termination where necessary; per-tenant quotas; no persistent mutable guest state. Use documented runtime isolation and independent review before external untrusted execution.
- Separate disposable build workers from web and runtime; least-privilege object store, no production secrets, read-only toolchain, no arbitrary dependency downloads, no uncontrolled shell/network.
- Validate every schema, UI tree, manifest and response; safe errors, no secret leakage. Same-origin host browser endpoint, CSRF protection, safe rendering and CSP as appropriate.
- Signed immutable artifacts and install snapshots, key rotation, environment binding, audit, scoped credentials, revocation and replay prevention.
- Structured logs/traces and health checks, with IDs and timings not raw business data. Monitor guard denials vs runtime failures, stale snapshots, activation failures, queue delay, build/test success, model cost. Define retention and deletion policy; backups and restore test.
- No production deployment until threat-model review, isolation/fault tests, dependency review and external security review appropriate to pilot scope. Prototype is not production-ready.

## 12. Reference applications

Build a deliberately ordinary TypeScript/React field-service app with Postgres-backed jobs, users, tenant membership and job completion service. Complete the base app BEFORE integrating SDK; keep baseline tagged to measure integration changes. Tenant A and B share code. Core app has basic access control and direct API; no artificial extension-specific domain logic beyond explicit integration points. Host stores authoritative job evidence/approval records for guard snapshots; feature storage retains checklist answers and draft metadata. Use a host-approved record-inspection action to commit verified evidence/approval records with authorization. For demo, photo references are synthetic and validated; never imply a checkbox is a real supervisor approval.

Acceptance cases: A cannot complete without 3 verified photo references, completed checklist or approved supervisor on commercial jobs over $5,000 (integer cents; threshold inclusive/exclusive explicitly tested); standard jobs follow original rules. B remains unaffected. Non-supervisor cannot approve; wrong tenant cannot read/write or invoke; direct API cannot bypass hook. Two guards deny-wins. Extension form saves/reloads. Host operation remains authoritative. Change contract field and behavior in branches, show CI detects both. Disable/rollback and restore records. Test management outage and expired cache.

Second integration: an independently designed order/quote application (or external design partner app), different route/component structure, expose one quote approval guard, one slot and one resource. Record integration effort without rewriting its architecture. Do not count a second app generated from the first template as evidence of general adoption.

## 13. Repository layout

```text
/
  apps/management/       # Laravel Rust skeleton, Inertia React pages
  apps/reference-field-service/  # ordinary host example
  apps/reference-orders/         # second integration (later)
  crates/protocol/       # wire schemas/types, verification, fixture tests
  crates/runtime/        # Rust local sidecar, sandbox adapter, storage
  crates/build-worker/   # job runner and sandboxed compiler orchestration
  packages/server-sdk/   # Node server integration, trusted context
  packages/react-sdk/    # slots, renderer, host adapters
  packages/guest-sdk/    # constrained TypeScript guest authoring API
  packages/cli/          # setup, local dev, contracts and CI checks
  protocol/             # canonical JSON schemas and conformance fixtures
  examples/features/installation-compliance/
  docs/                 # quickstart, integration, threat model, ADRs
  infra/                # Compose, local object store, worker config
  tests/e2e/            # cross-plane, host, security and outage tests
  Cargo.toml
  pnpm-workspace.yaml
```

Follow generated Laravel Rust conventions inside management instead of imposing generic Axum structure. Keep wire types and runtime independent of it. Pin package versions and lockfiles; CI format/lint/test Rust and TS, build UI and run E2E with Postgres/runtime. Single documented bootstrap command after prerequisites; seed demo data. No paid service credentials required for core test suite; AI uses deterministic fake provider for CI.

## 14. Milestones and gates

Time boxes below are planning targets for a solo developer, not promises. Stop and reassess if a gate fails. Manual-first; no polished chat editor until runtime and integration work.

| Phase | Deliverables | Exit gate |
|---|---|---|
| 0 — 2–3 days | Verify Laravel Rust beta; pin versions; runtime spike; threat model; ADRs for deployment, UI and ABI | Scaffold/auth/DB/queue/Inertia smoke tests pass; sandbox compiles TS, enforces limits and isolation, or choose documented constrained fallback |
| 1 — week 1 | Ordinary reference app; protocol schemas; SDK; one slot, resource and authoritative guard | Handwritten feature affects A only; B unaffected; direct API enforced; local setup documented |
| 2 — week 2 | Feature storage, UI renderer, pure sandbox, grants, private runtime API | Manual bundle UI/data/guard end-to-end; cross-tenant and hostile runtime tests pass |
| 3 — week 3 | Laravel registry, drafts/builds, approval, signed artifacts and install sync | Install signed version, runtime ack; atomic activation, rollback, offline and expiry tests pass |
| 4 — week 4 | Contract snapshots, diff, fixture harness, CI gate, impact report | Schema and semantic regressions detected; incompatible release fails CI; repair passes |
| 5 — week 5 | Minimal AI generation and preview, bounded repair, audit and source export | Request -> supported feature draft -> test -> human approval; unsupported feature reports missing contract; no prod writes in preview |
| 6 — week 6+ | Second app, external developer onboarding, metrics, security hardening | Independent integration under one engineer-day target; measured latency and isolation; design partner pilot only after safety gate |

Full roadmap: after validation add async events/outbox, pure transform hooks with explicit composition, reusable feature templates, partner authoring, more UI primitives, CI SDKs for other languages, tenant-admin self-service and optional managed execution. Do not build marketplace, arbitrary JS/React, arbitrary npm, general workflow engine, customer-specific forks, full schema migrations, GitHub App, billing or enterprise SSO in the MVP. Manual invoicing for pilots.

## 15. Test strategy and definition of done

- Protocol: canonical fixtures shared between Rust/TS; malformed payloads, schema mismatch and version matrix.
- SDK: one clean integration tutorial; host error behavior, permission checks, no provider needed for zero features; no server secrets in client bundles.
- Runtime: known-good/deny/trap/infinite loop/memory flood/forbidden import/oversize output; tenant isolation and concurrent guard tests; pure deterministic outputs.
- Management: org isolation, scoped service credentials, queue retries, idempotent builds, immutable versions, approval tied to digest, grants and audit.
- Publishing: invalid signature, old generation, partial download, stale state, restart, management outage, expiry, kill switch, rollback compatibility.
- Product: native UI, save/reload, actual host mutation gate, tenant B unaffected, keyboard/accessibility basics, no fake supervisor authority.
- Compatibility: structural diff, semantic-only regression, affected install mapping, multiple guards, stale installation generation, CI nonzero on unknown/failure.
- AI: fake provider tests, unsupported requests, permission escalation, prompt injection from untrusted source, bounded repair, no publish tool.

Each milestone requires automated tests, reproducible setup, sample fixtures, actual results with hardware and versions, docs, and written limitations. Never mark simulated or mocked tests as proof of production security. A feature is only installable after exact artifact approval and all required checks. Track integration time, review effort and baseline comparisons, not just number of generated lines.

## 16. Business validation in parallel

Do not spend six weeks in isolation. Collect 30 declined/custom requests from at least 10 SaaS vendors; prioritize ones mixing native UI, data and existing behavior. Ask for the last actual request, engineering effort, cost/deal impact, current workaround, willingness to expose hooks and security/deployment constraints. Compare each against custom fields, existing workflow/rules systems, embedded app builders and direct implementation. Existing alternatives include TailorKit (sandboxed native extensions), Differ (adaptive variants), Vezel (embedded customization), Prismatic (workflows), and GoRules (decision logic). TailorKit is close enough that the first demo must prove value in **server-side behavior and ongoing compatibility**, not merely UI generation. Do not claim competitors lack a capability without checking current docs and testing.

Recruit 3 pilot integrations; target 5 real installed features, 2 paying design partners, at least 50% lower total engineering/review effort versus the actual baseline, and one successful host upgrade. These are go/no-go hypotheses, not actual results. Test a vendor-led implementation service first; potential pilot price $250–$1,000 plus $99–$299/month as experiments, not established prices. Measure costs of support, sandbox compute and AI. If setup is consistently too hard, most requests need unexposed core changes, or existing rules/workflow tooling already solves them cheaply, narrow or reconsider. If customers mostly want UI, don't automatically retreat to building dashboards: decide whether that market is worth competing in.

## 17. First coding-agent task (execute only Phase 0)

1. Initialize a new repository and scaffold official Laravel Rust + Inertia React. Read generated framework agent skills and docs. Pin versions, add local Postgres and object store, run smoke tests for auth, policy, migration, queue and Inertia. Record exact commands and results.
2. Initialize independent Cargo protocol/runtime crates and pnpm packages. Write ADRs: shared-core vs forks, local data plane, pure guard vs arbitrary workflow, declarative UI, versioning/revocation policy. Mark tentative choices explicitly.
3. Build minimal TS guest -> WASM -> Rust host proof. Test allow, deny, timeout, memory/resource limit, forbidden capabilities and deterministic repeated calls. Benchmark on named hardware; verify enforceable limits, don't just assume. If spike fails, report alternatives and do not implement full runtime yet.
4. Draft the canonical contract/schema and one guard fixture shared between Rust and TS. Write a one-page quickstart with proposed integration API. No management feature editor, billing or AI integration yet.
5. Deliver a runnable demo, tests, known issues, dependency versions and decision log. Stop at the Phase 0 gate and review results before Phase 1.

## 18. Unresolved questions and assumptions

- Exact Laravel Rust beta APIs, stability and deployment support need real smoke testing; no code has been executed for this framework in this document.
- Extism/Wasmtime choice, guest compiler capabilities and actual resource limits are unverified. UI protocol deliberately constrained. No promise of arbitrary application customization.
- Runtime sidecar and 24-hour signed lease are proposed defaults; customer deployment/revocation preferences may require different policy. Offline management cannot guarantee immediate remote revocation.
- Cross-store consistency for custom data and authoritative host actions is a design risk; use host-owned approval/evidence for demo and explicitly validate production semantics.
- Compatibility tests require meaningful fixtures/host integration, not just schema diffs. Full combinatorial compatibility remains unsolved.
- Initial integration budgets, pricing and six-week prototype schedule are targets. Market demand and competitive differentiation are not yet proven.
- Name, licensing specifics, hosting region, model provider and enterprise requirements remain undecided. SDK/protocol open-source is intended; decide license before publishing.

## References (checked December 2, 2026)

- Laravel Rust official launch: https://laravel.com/blog/introducing-laravel-for-rust
- Laravel Rust beta status and Cloud: https://laravel.com/blog/laravel-rust-and-laravel-cloud-for-every-framework
- Laravel Rust crate documentation: https://docs.rs/laravel-rust/latest/laravel/
- Extism host quickstart: https://extism.org/docs/quickstart/host-quickstart/
- Extism guest quickstart: https://extism.org/docs/quickstart/plugin-quickstart/
- TailorKit: https://tailorkit.dev/

These references support technology availability and competitor positioning; this document's architecture, APIs, estimates and acceptance criteria are proposed decisions, not verified implementation results.
