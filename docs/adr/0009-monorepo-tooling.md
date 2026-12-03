# ADR-0009: Monorepo tooling, local infrastructure and the `packages/protocol` package

- **Status:** tentative (individual rows below are marked separately)
- **Date:** 2026-12-02
- **Spec refs:** §3 (Locked stack: local dev, artifact storage, protocol), §9, §11, §13, §15;
  `docs/plans/implementation-plan.md` §1, §3

## Context

The spec fixes the broad stack: a Cargo workspace, a pnpm workspace, Docker Compose, pinned tools
and lockfiles, S3-compatible storage with "MinIO or equivalent" locally (§3), and the repository
layout (§13). It leaves the concrete tools open. Several parallel agents work in separate
worktrees, so the tooling must be reproducible from one command, fast enough for pre-commit
hooks, and strict about supply chain, because build inputs are untrusted (§9, §11).

## Decision

| Area                 | Choice                                                                                                                                                                               | Status                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Tool pinning + tasks | **mise** pins Node, pnpm, cargo-nextest, cargo-deny, taplo, typos, actionlint and lefthook, and runs the top-level tasks. `mise run check` is the single gate for local runs and CI. | adopted in Wave 0                                    |
| Rust toolchain       | `rust-toolchain.toml` pins 1.100.1 with wasm targets (laravel-rust 0.1.4 needs MSRV 1.99).                                                                                           | adopted in Wave 0                                    |
| TS workspace         | **pnpm** workspace with a `catalog:` for shared versions. No Turborepo for now.                                                                                                      | adopted in Wave 0                                    |
| TS toolchain         | **TypeScript 7** (`tsc -b`, project references), **oxfmt** (format, including Markdown), **oxlint** with type-aware rules, **Vitest**. All exact pins.                               | adopted in Wave 0; oxfmt is pre-1.0                  |
| Rust checks          | rustfmt, clippy `-D warnings`, cargo-nextest, **cargo-deny** (advisories, license allowlist, crates.io only)                                                                         | adopted in Wave 0                                    |
| Git hooks            | **lefthook**: format/lint/typos on staged files, plus a Conventional Commits check                                                                                                   | adopted in Wave 0                                    |
| Supply chain (npm)   | `allowBuilds: {}` (no install scripts), `blockExoticSubdeps`, `minimumReleaseAge: 1440`, `trustPolicy: no-downgrade`, exact saves; Dependabot ignores `laravel-rust`                 | adopted in Wave 0                                    |
| Object store         | **SeaweedFS** (`chrislusf/seaweedfs:4.56`, `weed mini`) on port 8333 replaces MinIO, which **no longer publishes images**                                                            | tentative until WP-A S3 put/get smoke test           |
| Postgres             | `postgres:18.7-alpine` on **54320** (avoids clashing with a local 5432), with two databases and roles: `adaptive_control` and `adaptive_runtime`                                     | adopted in Wave 0; DB split verified by WP-A         |
| `packages/protocol`  | **New package, not in spec §13**: `@adaptive/protocol` holds the TS wire types and validators generated from `protocol/` in one place. The SDK packages import it.                   | tentative until WP-C generation and drift check land |

## Alternatives considered

- **Turborepo / Nx.** Caching and task graphs help once TS builds get slow. Today they would add
  a dependency and a config layer for a handful of packages. Revisit if build time grows.
- **Prettier + ESLint.** Mature, but slower and with a larger dependency tree. The oxc tools
  cover our needs. The risk is pre-1.0 churn in oxfmt, which exact pins contain.
- **asdf / Volta / Nix.** mise covers tool pinning and task running in one file. Nix would be
  more hermetic but is a steep requirement for an external developer (§4.4).
- **MinIO.** Named in the spec, but it no longer publishes container images. Building it from
  source is extra maintenance. **Garage** and **LocalStack** were options. SeaweedFS's single-binary
  `weed mini` mode was the simplest S3-compatible drop-in.
- **Duplicated wire types in each SDK package**, which is what spec §13 implies. That gives
  several copies that can drift. A single generated package keeps one source of truth, and the
  cross-language fixtures check it.
- **husky + commitlint.** These pull in npm dependencies for something lefthook and a small shell
  check already do.

## Consequences

- Contributors need only mise, rustup and Docker. `mise install`, `mise run bootstrap` and
  `mise run check` reproduce CI.
- Pre-1.0 tools (oxfmt, the TS 7 native compiler, laravel-rust) can break on upgrade. Upgrades are
  manual and must pass `mise run check`.
- SeaweedFS's S3 compatibility is narrower than AWS S3. The artifact store should use only basic
  object operations (put, get, head, list), so it can be swapped later.
- `packages/protocol` is a deviation from §13. It must be mentioned whenever §13 is cited, and the
  repo map in `CLAUDE.md` already lists it.

## Verification

- **Wave 0 exit criteria** (implementation plan §3.9): `mise run check` passes on a clean clone,
  and `mise run infra:up` brings Postgres and SeaweedFS up healthy. WP-D re-ran `mise run check`
  on its branch. The result is recorded in the WP-D report, not here.
- **WP-A smoke test (g):** S3 put/get against SeaweedFS through Laravel Rust's `s3` feature. If it
  fails, this ADR is revised and another S3-compatible store is chosen.
- **WP-C:** generated TS types in `packages/protocol` and Rust types from the same schemas, with a
  CI drift check and shared fixtures passing in both languages.
- **CI:** the GitHub Actions workflow runs the same mise tasks once a remote exists. It has not
  run yet because there is no remote.
