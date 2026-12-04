# Eachform

Infrastructure for delivering customer-specific features into B2B SaaS apps without forks.
Spec: `docs/spec/eachform-software-implementation-plan.md`. Plan and work packages:
`docs/plans/implementation-plan.md`. **Phase 3 complete** (gate report: `docs/phase3/gate-report.md`); Phase 4 drafted, not started (`docs/plans/phase4-plan.md`).

## Repo map

| Path                            | What                                                                                                                        |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `apps/management/`              | Control plane: Laravel Rust + Inertia React. Read its `AGENTS.md` and `.agents/skills/` (framework docs) before changing it |
| `apps/reference-field-service/` | Ordinary host app used as the integration testbed (Phase 1)                                                                 |
| `apps/marketing/`               | eachform.io: static Astro site, independent of the product stack. Claims follow `src/lib/claims.ts`; see its README         |
| `crates/protocol`               | Rust wire types, canonical JSON, verification                                                                               |
| `crates/runtime`                | Customer-adjacent sidecar: sandbox, feature storage, snapshot sync                                                          |
| `crates/build-worker`           | Disposable compiler/validator for untrusted feature source                                                                  |
| `packages/protocol`             | TS wire types/validators generated from `protocol/`                                                                         |
| `packages/server-sdk`           | Host **backend** SDK (`@eachform/server`): contracts, trusted context, guard calls                                          |
| `packages/react-sdk`            | Host **frontend** SDK (`@eachform/react`): `FeatureSlot`, renderer                                                          |
| `packages/guest-sdk`            | API that **feature code** is written against; compiled to WASM, runs sandboxed                                              |
| `packages/cli`                  | `eachform` CLI: init, dev, contracts export/check                                                                           |
| `protocol/`                     | Canonical JSON Schemas (2020-12) and shared Rust/TS conformance fixtures                                                    |
| `docs/adr/`                     | Architecture decision records (copy `0000-template.md`)                                                                     |
| `infra/`                        | Docker Compose: Postgres (control + runtime DBs) and SeaweedFS (S3)                                                         |

## Commands

```sh
mise install && mise run bootstrap   # tools, deps, git hooks, .env
mise run check                       # the gate: ts + rust + repo lint (what CI runs)
mise run fmt                         # format everything
mise run infra:up | infra:down       # local Postgres :54320 + S3 :8333
mise run management:test             # Laravel Rust DB/S3 smoke tests (needs infra:up)
mise run refapp:test                 # reference app DB tests (needs infra:up)
mise run tls:check                   # Postgres TLS 1.3 + X25519MLKEM768 assertions (needs infra:up)
mise run e2e                         # Phase 1 exit gate: real runtime + Next app + Chromium (needs infra:up, e2e:browsers)
mise run test:timing                 # strict latency suite (quiet machine only); see docs/testing.md
mise run marketing:dev | marketing:e2e  # eachform.io site: local dev, browser tests (needs e2e:browsers)
mise tasks                           # list all tasks
```

Tool versions are pinned in `mise.toml` and `rust-toolchain.toml`. Don't install global tools.

## Rules

- `mise run check` must pass before you report work as done. Report failures verbatim; don't paper over them.
- **Never invent Laravel Rust APIs.** It is beta: verify against the bundled skills in
  `apps/management/.agents/skills/` (version-matched docs path: run
  `apps/management/.agents/skills/writing-laravel-rust-apps/scripts/docs-path.sh`) and prove it by
  compiling and running. If something is unusable, document it and stop.
- Cryptography follows ADR-0010: no RSA/ECC in our protocols (symmetric MACs; SLH-DSA/ML-DSA for
  signatures); TLS 1.3 only with ML-KEM hybrid key exchange where TLS is unavoidable.
- Guest/feature code and build inputs are **untrusted**, even when we wrote them. No network, fs,
  clock or randomness in guards. Fail closed.
- Host owns identity, authorization and commits. Never derive tenant/actor from browser input.
- Pin exact versions. New npm deps go through the `catalog:` in `pnpm-workspace.yaml`; new Rust deps
  through `[workspace.dependencies]`. Dependency install scripts are blocked (`allowBuilds`).
- Try to keep source and test files under about 500 lines: split by responsibility, and put new logic
  in a new module rather than growing a large file. A guideline, not a gate; generated code, fixtures
  and schemas are exempt. Split existing large files in separate, behavior-preserving commits.
- TS: ESM only, named exports only, import sibling files with `.ts` extensions. Tests are `*.test.ts`
  next to the source. Rust: no `unsafe`, no `unwrap`/`expect` outside tests.
- Conventional Commits (`feat(runtime): …`, `spike(sandbox): …`). Work on a `wp/<id>-<slug>` branch.
- Subagents edit only the paths their work package owns. Request root config changes in your
  report instead of making them.
- Record decisions as ADRs. Mark unverified choices `tentative`. Record exact commands, versions
  and results in `docs/phase0/*.md`.
