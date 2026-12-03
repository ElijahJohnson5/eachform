# Management (control plane)

Laravel Rust (`laravel-rust` 0.1.4, beta) + Inertia React. Scaffolded with the official
`laravel new management --rust` (Laravel CLI 0.4.0); every later change to the starter is a
separate commit. Agent instructions: [`AGENTS.md`](AGENTS.md) and the framework's bundled skills in
[`.agents/skills/`](.agents/skills/).

```sh
mise run infra:up              # Postgres + S3 (SeaweedFS) from infra/compose.yml
mise run management:test       # Laravel Rust feature/smoke tests against them
```

Phase 0 results, deviations from the starter and known gaps: `docs/phase0/laravel-rust.md`.
