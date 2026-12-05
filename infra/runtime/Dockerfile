# syntax=docker/dockerfile:1
#
# eachform-runtime sidecar image. Build from the repository root:
#
#   docker build -f infra/runtime/Dockerfile -t eachform-runtime:dev .
#
# The build context is filtered by infra/runtime/Dockerfile.dockerignore (allow-list).
# Base images are pinned by digest; bump the tag and digest together.

# --- build -------------------------------------------------------------------------------------
# Same Rust as rust-toolchain.toml (1.100.1). The toolchain file itself is not copied: it would
# make rustup download components and wasm targets the runtime does not need.
FROM rust:1.100.1-slim-trixie@sha256:391b75c3f92c9be38199a8c5b93a4e05394f1b33e288aac99f327706f918a578 AS build
# Parallel rustc jobs; set lower on a shared machine (--build-arg CARGO_BUILD_JOBS=4).
ARG CARGO_BUILD_JOBS=4
ENV CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS}
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates ./crates
# crates/protocol embeds the schemas at compile time.
COPY protocol/schemas ./protocol/schemas
# apps/management is a workspace member: its manifest is needed to resolve the locked workspace,
# its sources are not (it is never built here).
COPY apps/management/Cargo.toml ./apps/management/Cargo.toml
RUN mkdir -p apps/management/src \
  && touch apps/management/src/lib.rs apps/management/src/main.rs \
  && rustc --version | grep -q '^rustc 1\.100\.1 '
RUN --mount=type=cache,target=/usr/local/cargo/registry \
  --mount=type=cache,target=/src/target \
  cargo build --release --locked -p eachform-runtime --bin eachform-runtime \
  && install -D -m 0555 target/release/eachform-runtime /out/eachform-runtime

# --- runtime -----------------------------------------------------------------------------------
# Distroless: glibc + libgcc only, no shell or package manager, non-root user 65532.
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2
# One binary serves the API, the container health check and the sandbox's compile-budget probe
# (`__compile-probe`), which the runtime starts as a resource-limited child of its own executable:
# it must stay at this path and be named eachform-runtime.
COPY --from=build /out/eachform-runtime /usr/local/bin/eachform-runtime
USER 65532:65532
# Inside the container the API listens on all interfaces so the host backend can reach it over
# the private compose network. Never publish it on a public interface (see README.md).
ENV EACHFORM_RUNTIME_LISTEN=0.0.0.0:7171 \
  EACHFORM_RUNTIME_LOG_FORMAT=json \
  EACHFORM_RUNTIME_LOG=info
EXPOSE 7171
HEALTHCHECK --interval=5s --timeout=3s --start-period=60s --retries=3 \
  CMD ["/usr/local/bin/eachform-runtime", "healthcheck"]
STOPSIGNAL SIGTERM
ENTRYPOINT ["/usr/local/bin/eachform-runtime"]
# Local mode by default, with the installation config mounted at /etc/eachform. The path is a
# flag, not EACHFORM_LOCAL_CONFIG: an image variable cannot be unset by `docker run` or compose,
# and managed mode (`serve --control-plane …`, infra/compose.local.yml) refuses any config path.
CMD ["serve", "--config", "/etc/eachform/eachform.local.json"]
