# Subagent implementation plan

**Status:** Phase 0 complete; awaiting gate review ([gate report](../phase0/gate-report.md)) · **Date:** 2026-12-02 · **Source spec:** `adaptive-software-implementation-plan.md` (rev 0.1)

This plan turns the spec into work packages (WPs) that subagents can run in parallel. Phase 0 is planned in detail. Phases 1–6 are only sketched, because the Phase 0 spikes will change them. Work stops at the Phase 0 gate for human review (spec §17.5).

---

## 1. Decisions taken for this plan

| Topic         | Decision                                                                                                     | Notes                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| Plan depth    | Phase 0 in detail, Phases 1–6 sketched                                                                       | Replan after the gate                                                            |
| Task runner   | **mise** pins tool versions and runs top-level tasks; **pnpm -r** runs the TS workspace; **cargo** runs Rust | No Turborepo for now. Revisit if TS build times grow                             |
| Git / CI      | Local `git init` on `main`, GitHub Actions workflow files committed, no remote yet                           | `gh repo create` later                                                           |
| TS format     | **oxfmt**                                                                                                    | Pinned exact version (pre-1.0)                                                   |
| TS lint       | **oxlint** with type-aware rules via `oxlint-tsgolint`                                                       | Pinned exact version                                                             |
| TS compiler   | **TypeScript 7** (native) for `tsc -b` typecheck/build                                                       | Project references; no bundler until we publish                                  |
| TS tests      | **Vitest** (root `projects` config)                                                                          |                                                                                  |
| Rust          | `rustfmt`, `clippy` (`-D warnings`), `cargo-nextest`, `cargo-deny`                                           | Lints set once in `[workspace.lints]`                                            |
| Other formats | `taplo` (TOML), `typos` (spelling), `actionlint` (workflows)                                                 | All pinned through mise                                                          |
| Git hooks     | **lefthook**: format check + lint on staged files before commit; Conventional Commits message check          | Kept fast. Full checks run in CI                                                 |
| Package scope | `@adaptive/*`, all `"private": true`                                                                         | Provisional name (spec §1). No LICENSE file until a license is chosen (spec §18) |

### Toolchain facts checked on 2026-12-02

| Tool                | Installed locally    | Latest stable                        | Plan                                                                                                                  |
| ------------------- | -------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Rust                | 1.93.0               | 1.100.1                              | Pin **1.100.1** in `rust-toolchain.toml`. `laravel-rust` 0.1.4 needs MSRV **1.99**, so the local toolchain is too old |
| Node                | 22.12.0              | 26.14.0 LTS                          | Pin **26.x LTS** in `mise.toml`                                                                                       |
| pnpm                | 10.11.0              | 12.25.1                              | Pin in `packageManager` and `mise.toml`                                                                               |
| mise                | 2026.12.1 (upgraded) | 2026.12.1                            | 2025.10 couldn't install pnpm 12; `min_version` now enforces it                                                       |
| Docker / Compose    | 29.8 / v5.5          | —                                    | OK                                                                                                                    |
| Postgres image      | —                    | 18.7 (19.0 just released)            | `postgres:18.7-alpine`                                                                                                |
| Object store        | —                    | MinIO **no longer publishes images** | `chrislusf/seaweedfs:4.56` (`weed mini`) is the "MinIO or equivalent" (spec §3)                                       |
| laravel-rust        | —                    | 0.1.4 (beta)                         | Features `inertia`, `database-postgres`, `s3`                                                                         |
| extism / wasmtime   | —                    | 1.41.0 / 51.0.0                      | Sandbox spike candidates                                                                                              |
| oxlint / oxfmt      | —                    | 1.96.0 / 0.81.0                      |                                                                                                                       |
| typescript / vitest | —                    | 7.0.2 / 5.1.2                        |                                                                                                                       |
| zod                 | —                    | 4.6.7                                | Only the SDK's schema converter uses it                                                                               |

Bootstrap should re-run these version checks and pin exact versions. Lockfiles get committed (`pnpm-lock.yaml`, `Cargo.lock`).

---

## 2. How the subagents work

**The main agent orchestrates and integrates.** It runs Wave 0 itself, sends out the WPs, reviews their reports, merges branches, runs the full check suite and writes the gate report. Subagents do not merge.

**Isolation.** Every WP after Wave 0 runs in its own git worktree (`isolation: "worktree"`) on a branch named `wp/<id>-<slug>`. Each WP **owns a set of paths** and edits nothing outside them. If a WP needs a change to root config (`mise.toml`, `pnpm-workspace.yaml`, root `Cargo.toml` members/deps, CI, compose), it describes the change in its report. The orchestrator applies it during merge. This prevents merge conflicts on shared files.

**Brief template.** Every WP brief includes:

```
Goal: <one paragraph>
Read first: CLAUDE.md, docs/plans/implementation-plan.md §<n>, spec §<refs>, <external docs>
You own: <paths>   Do not edit: everything else (request root changes in report)
Constraints: pin versions; no invented framework APIs (compile and run them to prove them);
  record exact commands and outputs; tests must run through `mise run <task>`;
  Conventional Commits on your branch; stop and report if blocked rather than substituting
  a different technology silently.
Deliverables: <code, tests, docs>
Acceptance: <commands that must pass + facts the report must contain>
Report format: summary · what passed/failed (with command output excerpts) · versions ·
  deviations from spec · requested root-config changes · open questions · known issues
```

**Review.** For security-sensitive WPs (the sandbox), the orchestrator also starts an **independent reviewer subagent**. The reviewer gets the code and the test matrix but not the implementer's conclusions (spec §5.3: "do not assume a library is secure by default").

**Docker contention.** Only WP-A needs Postgres/object store in Phase 0. WPs that later share compose use a per-worktree `COMPOSE_PROJECT_NAME` and port overrides from `.env`.

---

## 3. Wave 0 — repository bootstrap (orchestrator, sequential)

Every later WP depends on this, and worktrees need an initial commit, so the orchestrator does it directly rather than delegating.

### 3.1 Git

- `git init -b main`; user identity comes from the global config.
- `.gitattributes`: `* text=auto eol=lf` (important on WSL), lockfiles marked `-diff linguist-generated`, `*.wasm binary`.
- `.gitignore`: `node_modules/`, `target/`, `dist/`, `.env*` (except `.env.example`), `coverage/`, `*.log`, `.DS_Store`, `infra/data/`, `.mise.local.toml`, `/tmp/`.
- `.editorconfig`: LF, UTF-8, 2-space indent (4 for `*.rs`), final newline.
- Move the spec to `docs/spec/adaptive-software-implementation-plan.md` so the root stays clean. Every brief refers to it there.

### 3.2 Toolchain pinning — `mise.toml`

```toml
[tools]
node = "26.14.0"
pnpm = "12.25.1"
"cargo:cargo-nextest" = "<pin>"
"cargo:cargo-deny" = "<pin>"
"cargo:taplo-cli" = "<pin>"     # or aqua/ubi backend if faster
typos = "<pin>"
actionlint = "<pin>"
lefthook = "<pin>"
# Rust itself is pinned via rust-toolchain.toml (rustup), not mise

[env]
_.file = ".env"

[tasks.bootstrap]   # .env from example, pnpm install, cargo fetch, lefthook install
[tasks.fmt]         # oxfmt --write . && cargo fmt --all && taplo fmt
[tasks.ts]          # ts:fmt, ts:lint (oxlint --type-aware), ts:typecheck (tsc -b), ts:test (vitest)
[tasks.rust]        # rust:fmt, rust:lint (clippy -D warnings), rust:test (nextest), rust:deny
[tasks."repo:lint"] # typos, taplo fmt --check, actionlint
[tasks.check]       # depends: ts, rust, repo:lint   ← CI runs the same tasks
[tasks."infra:up"] / "infra:down" / "infra:reset"
```

`rust-toolchain.toml`: `channel = "1.100.1"`, components `rustfmt`, `clippy`, targets `wasm32-unknown-unknown`, `wasm32-wasip1`.

### 3.3 TypeScript workspace

- `package.json` (root, private): `packageManager: "pnpm@12.25.1"`, `engines.node`, devDeps `oxlint`, `oxlint-tsgolint`, `oxfmt`, `typescript`, `vitest`, `@types/node`. Scripts delegate to mise tasks.
- `pnpm-workspace.yaml`: packages `apps/*`, `packages/*`, `examples/**`, `tests/*`. Use a **catalog** for shared versions. Set `onlyBuiltDependencies: []` (deny install scripts by default; spec §9/§11) and `strictPeerDependencies: true`.
- `.npmrc`: `engine-strict=true`, `save-exact=true`.
- `tsconfig.base.json`: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `module`/`moduleResolution: nodenext`, `isolatedDeclarations` in library packages, `composite: true`. Root `tsconfig.json` has only references.
- `.oxlintrc.json`: plugins `typescript`, `unicorn`, `import`, `oxc`, `vitest`, plus `react` and `jsx-a11y` scoped to React packages through overrides. Categories `correctness: error`, `suspicious: error`, `perf: warn`. Ignore `dist`, `target`, generated files.
- `.oxfmtrc.json`: printWidth 100, single quotes, trailing commas. Ignore generated files and `apps/management` vendored assets if needed.
- `vitest.config.ts` at root using `test.projects: ['packages/*', ...]`.

### 3.4 Rust workspace

- Root `Cargo.toml`: `resolver = "3"`, `edition = "2024"`, `rust-version = "1.99"`, members `crates/*` (and `apps/management` if the scaffold allows it; WP-A decides).
- `[workspace.lints.rust]`: `unsafe_code = "forbid"`, `missing_debug_implementations = "warn"`. `[workspace.lints.clippy]`: `all = deny`, a selected few from `pedantic` (`unwrap_used`, `expect_used` in non-test code, `dbg_macro`, `todo`).
- `[workspace.dependencies]` for `serde`, `serde_json`, `thiserror`, `tracing`, `tokio`, etc. Members use `workspace = true`.
- `rustfmt.toml` (`imports_granularity = "Crate"`, `group_imports = "StdExternalCrate"`; these need nightly, so fall back to stable-only options if needed). `deny.toml` with a license allowlist, advisories and a sources restriction to crates.io.

### 3.5 Skeleton directories (spec §13)

Create these with a README stub and a minimal compiling member so the workspace builds green from day one:

```
apps/management/                (README only; WP-A scaffolds)
apps/reference-field-service/   (README only; Phase 1)
crates/protocol/   crates/runtime/   crates/build-worker/   (lib/bin stubs + 1 test each)
packages/protocol/              (NEW, not in spec §13: TS types/validators generated from protocol/)
packages/server-sdk/  packages/react-sdk/  packages/guest-sdk/  packages/cli/   (stub + 1 test each)
protocol/schemas/  protocol/fixtures/
examples/features/installation-compliance/
docs/adr/  docs/spec/  docs/plans/  docs/phase0/
infra/compose.yml
tests/e2e/
```

`packages/protocol` is a small deviation from spec §13. It keeps the generated TS wire types in one place instead of duplicating them across the SDK packages. It will be recorded as an ADR.

### 3.6 Local infra — `infra/compose.yml`

- `postgres` (pinned major, e.g. 18) with an init script that creates **two databases and two roles**: `adaptive_control` and `adaptive_runtime` (spec §3: separate DBs/credentials for control plane and runtime storage). Healthcheck.
- `objectstore`: SeaweedFS `weed mini` (MinIO images are no longer published) with the `artifacts` bucket and dev credentials from `.env`. Healthcheck.
- Volumes under `infra/data/` (gitignored). Ports come from `.env` with defaults in `.env.example`. Postgres listens on **54320** to avoid clashing with other local Postgres instances; S3 on 8333.

### 3.7 CI — `.github/workflows/ci.yml`

- Triggers: `push` to `main`, `pull_request`. `concurrency` cancels superseded runs. `permissions: contents: read`. Third-party actions pinned by SHA.
- Job `typescript`: `jdx/mise-action` → `pnpm install --frozen-lockfile` → `mise run ts` → `mise run repo:lint`.
- Job `rust`: mise-action → `Swatinem/rust-cache` → `mise run rust` (fmt check, clippy, nextest, `cargo deny`).
- Job `e2e`: added in Phase 1 (Postgres + object store via `mise run infra:up`).
- Add `.github/dependabot.yml` (cargo, npm, github-actions; weekly, grouped). Spec §3 forbids automatic adoption of untested beta upgrades, so ignore `laravel-rust` updates. Those are bumped manually.

### 3.8 Agent and contributor docs

- `CLAUDE.md` (root, short): repo map, `mise run check` as the single gate, ownership/worktree rules, "never invent Laravel Rust APIs: compile and run them to prove them", "treat generated/guest code as untrusted", commit conventions, and where ADRs and reports go.
- `docs/adr/0000-template.md` (MADR-style; fields: Status `tentative|accepted|superseded`, Context, Decision, Consequences, Verification).
- `README.md`: prerequisites (`mise`, `docker`, `rustup`), then `mise install && mise run bootstrap && mise run check`.
- `lefthook.yml`: pre-commit runs `oxfmt --check` and `oxlint` on staged TS/JS/JSON, `cargo fmt --check` on staged `.rs`, `typos` on staged files, `taplo fmt --check` on staged `.toml`. commit-msg runs a tiny Conventional Commits regex check (no commitlint dependency).

### 3.9 Wave 0 exit criteria

`mise install && mise run bootstrap && mise run check` passes on a clean clone. `mise run infra:up` brings Postgres and the object store up healthy. Initial commit: `chore: bootstrap monorepo tooling`. Tag `phase0-bootstrap`.

---

## 4. Wave 1 — Phase 0 work packages (parallel)

Four WPs with independent paths, all started in one batch.

### WP-A · Laravel Rust management scaffold and smoke tests

- **Spec:** §3 (locked stack and verification list), §6, §17.1
- **Owns:** `apps/management/**`, `docs/phase0/laravel-rust.md`, `docs/adr/0002-*.md`
- **Tasks:**
  1. Scaffold with the **official** Laravel Rust tooling (read laravel.com/rust, docs.rs/laravel-rust, github.com/laravel/rust-framework). Features: `inertia`, `database-postgres`, `s3`. Inertia + React + TS + Tailwind + shadcn/ui frontend, wired into the pnpm workspace as `@adaptive/management-ui` (or whatever the scaffold produces).
  2. Check the framework's bundled **agent skills/docs** into the repo at the path the framework expects, and reference them from `CLAUDE.md` (request this edit in the report).
  3. Smoke tests, each an automated test, run against compose Postgres/object store: (a) auth login/logout; (b) a policy that denies cross-org access; (c) migration up/down with FK + unique constraint; (d) transaction rollback on error; (e) DB queue job with retry and final failure; (f) Inertia page render with a typed prop; (g) S3 put/get against the local object store (SeaweedFS); (h) test harness/factories.
  4. Decide whether `apps/management` can be a member of the root Cargo workspace.
- **Acceptance:** `mise run test` includes these tests, and they pass. The report has a pass/fail table per capability, exact versions, framework gaps found, and a "narrow adapter needed?" verdict for each gap (spec §3: do not silently replace the backend).
- **Risk:** beta framework. If a capability is unusable, the WP documents it and stops. It does not work around it.

### WP-B · Sandbox spike: TS guest → WASM → Rust host

- **Spec:** §5.2, §5.3, §15 Runtime, §17.3
- **Owns:** `crates/runtime/**` (spike module `sandbox`), `packages/guest-sdk/**`, `examples/features/installation-compliance/hooks/**` (spike guests), `docs/phase0/sandbox.md`, `docs/adr/0004-guard-abi.md`
- **Tasks:**
  1. Pin the guest toolchain (Extism JS PDK compiler and its QuickJS/Javy and Binaryen deps) through mise/pinned downloads with checksums. Request the mise additions in the report.
  2. Minimal `guest-sdk`: `defineGuard((input) => ({ allowed, reasonCode?, message? }))` plus a build script that compiles one TS guard to `.wasm`.
  3. Rust host `evaluate_guard(module, input_json, limits) -> GuardOutcome` (`Allowed | Denied{reasons} | Unavailable{kind}`). Disable all WASI and host functions that are not needed.
  4. **Test matrix**, each case a test: allow; deny; invalid output; trap; infinite loop → timeout; memory flood → limit; oversize input (>64 KiB) rejected; oversize output (>16 KiB) rejected; forbidden import (fs/net/clock/random) fails at instantiation or call; determinism across 1k repeated calls; no state leaks between instances or tenants; cancellation; concurrent execution.
  5. Benchmark (criterion or a custom harness): cold start, warm p50/p95/p99 at 50 rps, with 1 and 3 guards. Record hardware (`lscpu`, RAM, WSL2 kernel).
  6. If Extism cannot hard-terminate or meet the limits, try **direct Wasmtime** (fuel/epoch interruption, `StoreLimits`). If that also fails, write up the constrained declarative-guard fallback. Do not ship arbitrary JS.
- **Acceptance:** all matrix tests pass, or each failure is shown and explained. The report includes real latency numbers against the targets (p95 < 25 ms, p99 < 75 ms) and states which limit mechanism actually enforces each budget.
- **Follow-up:** after WP-B reports, run a **WP-B-R independent security review** (reviewer subagent; read-only plus running tests). It tries to break isolation and limits and reports its findings separately.

### WP-C · Canonical protocol schemas and cross-language fixtures

- **Spec:** §3 (protocol row), §4.5, §5.1, §5.2, §8, §17.4
- **Owns:** `protocol/**`, `crates/protocol/**`, `packages/protocol/**`, `docs/adr/0005-protocol-versioning.md`
- **Tasks:**
  1. JSON Schema **2020-12** (dialect pinned via `$schema`) for: contract bundle (`protocolVersion`, app/env, slots, resources, actions, hooks, component catalog), feature manifest (§5.1, canonical JSON), guard input envelope and guard result, plus size/depth limits.
  2. Canonical JSON plus digest: pick and document a canonicalization (RFC 8785 JCS recommended) and a digest (`sha256:` prefix). Implement it in both Rust and TS.
  3. Generated types: Rust (typify or hand-written serde with schema conformance tests; pick one and justify) and TS (json-schema-to-typescript or equivalent) plus runtime validation (Ajv 2020 in TS; `jsonschema` crate in Rust). A generation task runs in `bootstrap`, and CI fails if the generated output differs from what is committed.
  4. Fixtures in `protocol/fixtures/{valid,invalid}/`, including the `job.beforeComplete` guard fixture for the $5,000 commercial-job rule (integer cents, boundary cases). **The same fixture files** are asserted by both Rust and TS tests, including identical digests.
- **Acceptance:** cross-language test passes; malformed and oversize payloads are rejected identically in Rust and TS; digests match byte-for-byte.
- **Coordination:** WP-B's guard input/output must match WP-C's schema. The orchestrator gives both the same draft envelope (spec §5.2 shape) up front and reconciles them at merge.

### WP-D · ADRs, threat model and quickstart draft

- **Spec:** §2, §3, §8, §10, §11, §17.2, §17.4
- **Owns:** `docs/adr/0001,0003,0006–0009-*.md`, `docs/threat-model.md`, `docs/quickstart.md`
- **Tasks:**
  1. ADRs, each marked `tentative` where unverified: 0001 shared core vs forks; 0003 local data plane and sidecar deployment; 0006 pure guard vs arbitrary workflow; 0007 declarative UI protocol; 0008 versioning, revocation and the 24h lease; 0009 `packages/protocol` deviation and monorepo tooling choices.
  2. Threat model from the §11 actor list: STRIDE table per plane (control, build, data, browser), assets, trust boundaries, required controls mapped to the tests that will prove them (a traceability table later phases fill in).
  3. One-page quickstart for the proposed integration API (§4.3), clearly labelled "proposed, not implemented".
- **Acceptance:** docs only, written in plain prose. Each ADR has a Verification section that points at the test or WP that will confirm or refute it.
- Light dependency on A/B/C: it drafts first, then the orchestrator patches it with spike results during integration.

---

## 5. Wave 2 — integration and Phase 0 gate (orchestrator)

1. Merge in order **C → B → A → D** (protocol first so B can align types). Resolve requested root-config changes, then `mise run check` green on `main` after each merge.
2. Run WP-B-R (independent sandbox review). Triage findings; fix or record as known issues.
3. Minimal runnable demo: `mise run demo:phase0` compiles the sample TS guard, evaluates the shared fixture in the Rust host, and prints allow/deny plus timings. Management app boots against compose and shows an Inertia page.
4. Write `docs/phase0/gate-report.md`: gate criteria from §14 Phase 0, pass/fail with evidence, exact dependency versions, hardware, benchmark numbers, known issues, decision log, and a recommendation (continue / fall back / reassess).
5. Tag `phase0-gate`. **Stop and hand off for human review.** Phase 1 does not start until this is approved.

---

## 6. Phases 1–6 sketch (to be replanned after the gate)

| Phase                                   | Likely parallel lanes (subagent WPs)                                                                                                                                                                                                                                                                                                                        | Sequencing notes                                                                                                                                                                   |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1** Reference app + first integration | (a) ordinary field-service app (TS/React + Postgres, jobs/users/tenants/completion service, direct API), **tagged baseline before any SDK work**; (b) `server-sdk` core: context resolution, resource/hook registration, Zod→JSON Schema with warnings; (c) `react-sdk` `FeatureSlot` + provider + error boundary; (d) runtime `evaluate-guard` private API | (a) must finish and be tagged before integrating (b–d) into it. Then a single integration WP wires slot, resource and guard and proves tenant A vs B plus a direct-API bypass test |
| **2** Storage, renderer, grants         | (a) runtime collection storage on `adaptive_runtime` DB (scoped keys, optimistic versions, no raw SQL); (b) UI AST validator (shared Rust/TS) + React host renderer + component mappings; (c) grants intersection + private runtime API auth; (d) hostile/cross-tenant test suite (separate agent, adversarial)                                             | Manual bundle end-to-end is the gate                                                                                                                                               |
| **3** Registry, builds, signing, sync   | (a) management domain model + migrations (§7); (b) build worker (isolated, disposable); (c) signing + snapshot generation; (d) runtime fetch/verify/atomic activate/ack/last-known-good                                                                                                                                                                     | (c) and (d) share the snapshot format, so it is defined first in `protocol/`                                                                                                       |
| **4** Compatibility + CI gate           | (a) structural schema diff classifier; (b) fixture harness + candidate host adapter; (c) `cli contracts export/check` + GH Actions example; (d) impact report UI                                                                                                                                                                                            | Needs a contract-branch scenario in the reference app                                                                                                                              |
| **5** AI authoring                      | (a) provider adapter + deterministic fake provider; (b) proposal/classification flow; (c) preview sandbox; (d) audit + source export                                                                                                                                                                                                                        | AI only after manual authoring works end to end                                                                                                                                    |
| **6** Second app, onboarding, hardening | (a) independently structured orders app (not from the template); (b) external-developer onboarding measurement; (c) perf/isolation measurement; (d) security hardening + review                                                                                                                                                                             | Business validation (§16) runs in parallel by the founder, outside agent scope                                                                                                     |

---

## 7. Open items to confirm before or during Phase 0

- **License** for SDK/protocol (spec §18). Until then there is no LICENSE file and every package is `private`.
- **GitHub remote**: create a private repo when ready; CI files are already in place.
- **Hardware for benchmarks**: currently a WSL2 machine (16 threads, 31 GiB). Numbers will be labelled as WSL2. A native Linux run may be needed for the record.
- **Model provider** for Phase 5. Not needed for Phase 0.
