# Images of the Eachform control plane for the local stack (`eachform dev --local`,
# infra/compose.local.yml). Build from the repository root, one target at a time:
#
#   docker build -f infra/management/Dockerfile --target management -t eachform-management:dev .
#   docker build -f infra/management/Dockerfile --target build-worker-service \
#     -t eachform-build-worker-service:dev .
#
# Two targets share one Rust build stage: management, the signing keytool and the build worker
# are compiled by one `cargo build` (one dependency graph, one feature resolution), and BuildKit
# reuses that stage for the second target. The context is filtered by
# infra/management/Dockerfile.dockerignore (allow-list).
#
# Every base image is pinned by digest (bump the tag and the digest together), and the one
# downloaded file (pnpm) by the sha256 that `ADD --checksum` verifies. No `# syntax=` line: it
# would fetch an unpinned Dockerfile frontend; the frontend built into Docker Engine >= 25
# supports `ADD --checksum` and cache mounts.
#
# linux/amd64 is what is built and tested; the bases are multi-architecture indexes.

# --- assets: the Console's frontend (Inertia React, Vite) --------------------------------------
# Node 26.14.0, the version in mise.toml.
FROM node:26.14.0-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS assets
# pnpm 12.25.1 (`packageManager` in package.json): the registry tarball, whose sha512 `integrity`
# is the registry's (sha512-psZ31wNN…); sha256 of the same bytes here. Run with node, never
# installed globally.
ADD --checksum=sha256:afbe1c8fc39c80df66d6ae92fb7454ef4849b51396dbdc0d21fd9c09680d6369 \
  https://registry.npmjs.org/pnpm/-/pnpm-12.25.1.tgz /tmp/pnpm.tgz
RUN mkdir -p /opt/pnpm && tar -xzf /tmp/pnpm.tgz -C /opt/pnpm --strip-components=1 && rm /tmp/pnpm.tgz
WORKDIR /src
# Every workspace manifest and the lockfile first (a frozen install checks the lockfile against
# all of them), so the install layer is reused until a manifest changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/management/package.json ./apps/management/
COPY apps/marketing/package.json ./apps/marketing/
COPY apps/reference-field-service/package.json ./apps/reference-field-service/
COPY packages/authoring/package.json ./packages/authoring/
COPY packages/cli/package.json ./packages/cli/
COPY packages/guest-sdk/package.json ./packages/guest-sdk/
COPY packages/protocol/package.json ./packages/protocol/
COPY packages/react-sdk/package.json ./packages/react-sdk/
COPY packages/server-sdk/package.json ./packages/server-sdk/
COPY packages/studio/package.json ./packages/studio/
COPY examples/features/installation-compliance/package.json ./examples/features/installation-compliance/
COPY examples/features/installation-compliance/hooks/package.json ./examples/features/installation-compliance/hooks/
COPY tests/bench/package.json ./tests/bench/
COPY tests/e2e/package.json ./tests/e2e/
# The Console and the workspace packages it renders with: no install scripts (`allowBuilds` in
# pnpm-workspace.yaml), lockfile frozen, the store in a build cache.
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
  node /opt/pnpm/bin/pnpm.mjs install --frozen-lockfile --filter '@eachform/management-ui...'
# Sources: the Console, and @eachform/react and @eachform/protocol, which Vite bundles from their
# TypeScript source (the `@eachform/source` condition, as in development).
COPY packages/protocol/src ./packages/protocol/src
COPY packages/react-sdk/src ./packages/react-sdk/src
COPY apps/management/vite.config.ts apps/management/tsconfig.json apps/management/components.json ./apps/management/
COPY apps/management/resources ./apps/management/resources
COPY apps/management/public ./apps/management/public
RUN node /opt/pnpm/bin/pnpm.mjs --filter @eachform/management-ui run build \
  && test -f apps/management/public/build/manifest.json

# --- build: management, keytool and the build worker, in release mode ---------------------------
# Same Rust as rust-toolchain.toml (1.100.1) and the same base and digest as infra/runtime. The
# toolchain file is not copied (rustup would fetch components and wasm targets not needed here).
FROM rust:1.100.1-slim-trixie@sha256:391b75c3f92c9be38199a8c5b93a4e05394f1b33e288aac99f327706f918a578 AS build
# Parallel rustc jobs (the machine that builds may be shared); the release profile is thin LTO
# with one codegen unit per crate (Cargo.toml).
ARG CARGO_BUILD_JOBS=4
ENV CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS}
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
# crates/protocol embeds the schemas, the build worker its seccomp profile, at compile time.
COPY protocol/schemas ./protocol/schemas
COPY infra/build-worker/seccomp-compile.json ./infra/build-worker/seccomp-compile.json
# Migrations are compiled into the management binary (build.rs watches them).
COPY apps/management/Cargo.toml apps/management/build.rs ./apps/management/
COPY apps/management/src ./apps/management/src
COPY apps/management/database ./apps/management/database
RUN rustc --version | grep -q '^rustc 1\.100\.1 '
# The target directory is the same cache mount infra/runtime/Dockerfile uses, so dependencies
# both builds share (wasmtime, the protocol crate, …) compile once per machine.
RUN --mount=type=cache,target=/usr/local/cargo/registry \
  --mount=type=cache,target=/src/target \
  cargo build --release --locked -p management -p eachform-keytool -p eachform-build-worker --bins \
  && install -D -m 0555 target/release/management /out/management \
  && install -D -m 0555 target/release/eachform-keytool /out/eachform-keytool \
  && install -D -m 0555 target/release/eachform-build-worker /out/eachform-build-worker

# --- the app directory the management binary runs in ---------------------------------------------
FROM busybox:1.37.0-musl@sha256:f6a95d611e0a8780fabdb2aec43e31275b2720dfefa3e41b16835bfc42454478 AS layout
# public/ (the built assets), resources/views/ (the root view) and storage/ (written at run
# time; compose mounts a tmpfs over it). Read-only except storage/, owned by the nonroot user.
COPY --from=assets /src/apps/management/public /stage/app/public
COPY apps/management/resources/views /stage/app/resources/views
RUN mkdir -p /stage/app/storage/app /stage/app/storage/logs \
  && chown -R 0:0 /stage/app && chmod -R a+rX,go-w /stage/app \
  && chown -R 65532:65532 /stage/app/storage \
  # The health check's HTTP client: busybox is statically linked and picks the applet by name,
  # so this file is `wget` and nothing else.
  && install -D -m 0555 /bin/busybox /stage/usr/local/bin/wget

# --- build-worker-service: the worker daemon (`eachform-build-worker run`) -----------------------
# The daemon leases builds from management and runs each in a fresh container of the build-worker
# toolchain image (infra/build-worker/Dockerfile) through the Docker CLI, so it needs the CLI and
# a Docker socket (compose mounts it; see infra/compose.local.yml for what that grants).
FROM docker:29.8.0-cli@sha256:eccaacfeed644c7de222ff047483568cb988dde95476fbaaf10ea2d04921bb66 AS docker-cli

FROM gcr.io/distroless/cc-debian13:nonroot@sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2 AS build-worker-service
# The static Docker CLI binary only (no plugins).
COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
# One binary serves the daemon and the sandbox's compile-budget probe (`__compile-probe`), which
# it starts as a child of its own executable.
COPY --from=build /out/eachform-build-worker /usr/local/bin/eachform-build-worker
ENV HOME=/tmp \
  PATH=/usr/local/bin:/usr/bin:/bin
LABEL org.opencontainers.image.title="eachform-build-worker-service"
USER 65532:65532
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/eachform-build-worker"]
CMD ["--version"]

# --- management: web, queue worker and scheduler from one image ----------------------------------
# Distroless: glibc + libgcc only, no shell or package manager, non-root user 65532.
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2 AS management
COPY --from=layout /stage/ /
COPY --from=build /out/management /usr/local/bin/management
# The SLH-DSA dev keytool: `eachform dev --local` generates the local stack's signing keys with it.
COPY --from=build /out/eachform-keytool /usr/local/bin/eachform-keytool
WORKDIR /app
# Listen on every interface inside the container; compose publishes it on 127.0.0.1 only.
ENV APP_BASE_PATH=/app \
  SERVER_HOST=0.0.0.0 \
  SERVER_PORT=8000 \
  PATH=/usr/local/bin:/usr/bin:/bin
LABEL org.opencontainers.image.title="eachform-management"
USER 65532:65532
EXPOSE 8000
# `/up` answers 200 once the application has started (laravel-rust deployment docs).
HEALTHCHECK --interval=2s --timeout=3s --start-period=30s --retries=30 \
  CMD ["/usr/local/bin/wget", "-q", "-O", "/dev/null", "http://127.0.0.1:8000/up"]
STOPSIGNAL SIGTERM
# `serve` (the default), `queue:work`, `schedule:work`, `migrate --force`, `eachform:seed-dev`.
ENTRYPOINT ["/usr/local/bin/management"]
CMD ["serve"]
