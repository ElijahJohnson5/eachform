# Adaptive (working name)

Infrastructure for mass-customized B2B software: deliver tenant-specific features (native UI,
tenant-scoped data and bounded server-side guards) into an existing SaaS product without forks.

> Status: Phase 0 (spikes). Nothing here is production-ready. See
> [the spec](docs/spec/adaptive-software-implementation-plan.md) and
> [the implementation plan](docs/plans/implementation-plan.md).

## Prerequisites

- [mise](https://mise.jdx.dev) ≥ 2026.12.1 (installs Node, pnpm and the CLI tools pinned in `mise.toml`)
- [rustup](https://rustup.rs) (the toolchain is pinned in `rust-toolchain.toml`)
- Docker with Compose v2

## Getting started

```sh
mise install
mise run bootstrap     # pnpm install, cargo fetch, git hooks, .env from .env.example
mise run check         # format, lint, typecheck, tests (TS + Rust), dependency policy
mise run infra:up      # Postgres on :54320, S3-compatible store on :8333
```

See [`CLAUDE.md`](CLAUDE.md) for the repo map and conventions.

## License

Not yet decided. All packages are private and unpublished.
