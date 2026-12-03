# Management (control plane)

Laravel Rust (`laravel-rust` 0.1.4, beta) + Inertia React. Scaffolded with the official
`laravel new management --rust` (Laravel CLI 0.4.0); every later change to the starter is a
separate commit. Agent instructions: [`AGENTS.md`](AGENTS.md) and the framework's bundled skills in
[`.agents/skills/`](.agents/skills/).

```sh
mise run infra:up              # Postgres + S3 (SeaweedFS) from infra/compose.yml
mise run management:test       # Laravel Rust feature/smoke tests against them
mise run management:seed       # migrate, seed the dev org/app/environment, print fresh tokens
mise run management:serve      # HTTP on MANAGEMENT_PORT (default 8000)
mise run management:work       # queue worker + scheduler (snapshot publisher, reissue, leases)
```

- Registry domain (Phase 3): `src/actions/` (domain services), `/api/v1` handlers in
  `src/http/handlers/api/`, schema and API reference in
  [`docs/phase3/management.md`](../../docs/phase3/management.md).
- Phase 0 results, deviations from the starter and known gaps: `docs/phase0/laravel-rust.md`.
