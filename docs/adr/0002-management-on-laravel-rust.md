# ADR-0002: Build the management app on Laravel Rust as a workspace member

- **Status:** tentative
- **Date:** 2026-12-02
- **Spec refs:** §3 (locked stack), §6, §7, §13, §17.1

## Context

Spec §3 locks the control plane to official Laravel Rust (Axum/Tokio underneath) with Inertia, React,
TypeScript, Tailwind and shadcn/ui, Postgres via framework models and migrations, database queues,
and S3-compatible artifact storage. Laravel Rust is beta (`laravel-rust` 0.1.4, released 2026-12-01).
Phase 0 has to show which framework capabilities hold up. If one does not, we document it and use a
narrow adapter, rather than quietly replacing the backend.

WP-A scaffolded `apps/management` with the official CLI (`laravel new management --rust`, Laravel
CLI 0.4.0). It then tested each required capability against the compose Postgres and SeaweedFS
using the framework's test harness. See [`docs/phase0/laravel-rust.md`](../phase0/laravel-rust.md).

## Decision

1. **Keep Laravel Rust for the control plane** (`laravel-rust = "=0.1.4"`, features `inertia`,
   `minijinja`, `database-postgres`, `s3`), and follow the generated layout and conventions inside
   `apps/management`. The framework's bundled `AGENTS.md`, `.agents/skills/` and version-matched docs
   are the source of truth for its APIs.
2. **Pin the framework exactly** and upgrade it only by hand, after `mise run management:test` passes
   on the new version.
3. **Make `apps/management` a member of the root Cargo workspace** with `[lints] workspace = true`,
   plus two crate-level allowances (`unused_qualifications`, `unreachable_pub`) that come from
   framework macros and conventions, not from our code.
4. **Make the frontend a pnpm workspace package** (`@adaptive/management-ui`) built with **plain
   Vite 8.3.8** rather than the starter's Vite Plus, and checked by the repo's oxfmt, oxlint and
   tsc. shadcn/ui (radix, nova preset) is added with the official shadcn CLI.
5. **Smoke-test framework behaviour in `mise run management:test`**, which needs the compose
   services. It stays out of `mise run check` until CI starts those services.
6. **No adapters yet.** For each gap, we use the framework's documented alternative (see
   Consequences).

## Alternatives considered

- **A standalone Cargo project for management (the starter's default).** This would avoid the
  workspace lint allowances, but it gives up the shared lockfile, `cargo deny` and clippy gate. Also,
  `laravel new` cannot even finish its build inside this repo until the app joins the workspace.
- **Keep Vite Plus with a `trustPolicyExclude` for `tsrs`.** This keeps the starter as generated, but
  it weakens the supply-chain policy for a pre-release TypeScript port, and that exemption was not
  approved. Plain Vite runs the same plugins.
- **Hand-roll Axum + sqlx for management.** Spec §3 rules this out, and every capability passed, so
  there is no reason to.

## Consequences

- Migrations are forward-only (there is no `down` in the framework). Schema changes are undone with
  new forward migrations, which matches spec §7's immutable-history stance.
- Inertia props are typed in Rust (`Serialize` structs) but not generated into TypeScript. Page
  `Props` types are written by hand, and `assert_inertia` tests guard the shape. A `ts-rs`-style
  generator is an option later.
- Test isolation depends on per-test database copies and an outer transaction. Constraint probes
  must run inside `db::transaction`, and the test database role needs `CREATE DATABASE`. For now the
  tests use the local superuser. An infra change to grant `CREATEDB` to `adaptive_control` (or a
  test role) is requested.
- Use `no_action_on_delete()` for refusing foreign keys: `db::is_foreign_key_violation` does not
  classify Postgres RESTRICT (SQLSTATE 23001).
- The framework's bundled skills mention npm and Vite Plus. `apps/management/AGENTS.md` maps them to
  the mise and pnpm commands.
- Upgrades to the beta framework will need re-running the smoke suite, and the framework may break
  APIs before 1.0.

## Verification

`mise run management:test` passed with 24 tests (WP-A, 2026-12-02): auth login and logout,
cross-organization policy denial (404), migration with FK and unique constraints, transaction
rollback and commit, database-queue retry and final failure through a real `queue:work`, an Inertia
render with typed props, S3 put/get/delete against SeaweedFS, and factories plus the test harness.
`mise run check` passes with management inside the Cargo workspace and the workspace lints applied.

This ADR stays **tentative** until three things happen: the suite runs in CI against compose
services, the Phase 1 work builds real control-plane features on it, and the `CREATEDB` and Vite Plus
open questions are settled.
