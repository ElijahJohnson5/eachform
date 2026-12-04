# eachform build-worker image: the pinned guest toolchain that compiles untrusted feature source.
# Build from the repository root (`mise run build-worker:image`):
#
#   docker build --platform linux/amd64 -f infra/build-worker/Dockerfile -t eachform-build-worker:dev .
#
# The build context is filtered by infra/build-worker/Dockerfile.dockerignore (allow-list).
#
# Every input is pinned: base images by digest, and each downloaded file by the sha256 that
# `ADD --checksum` verifies before the file is written. Extracted compiler binaries are then
# checked again against the hashes in packages/guest-sdk/src/build/toolchain.ts. The resulting
# image needs no network and no package manager at run time: `eachform-build-worker` starts one
# fresh container per build with `--network none`, a read-only root filesystem and no
# capabilities (see docs/phase3/build-worker.md for the flags and why).
#
# No `# syntax=` line on purpose: it would make BuildKit fetch an unpinned Dockerfile frontend
# image. The frontend built into Docker Engine >= 25 supports `ADD --checksum`.
#
# linux/amd64 only for now. arm64 needs its own archive and libatomic1 checksums (the binary
# hashes are already in toolchain.ts).

# --- fetch: download, verify and lay out the toolchain ------------------------------------------
# Debian 13 (trixie) slim, the same Debian release as the distroless base below. Only used to
# unpack archives (tar, gzip, dpkg-deb) and for /usr/bin/dash, the image's /bin/sh.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS fetch

# Node.js 26.14.0 (the version in mise.toml): sha256 from https://nodejs.org/dist/v26.14.0/SHASUMS256.txt.
ADD --checksum=sha256:a7fa9204c3f21869de0e3e6658ad8fbd119ade99de373d5791c3b72a7f34341c \
  https://nodejs.org/dist/v26.14.0/node-v26.14.0-linux-x64.tar.gz /fetch/node.tar.gz
# extism-js 1.7.0 and Binaryen 133: the archives' upstream `.sha256` files (docs/phase0/sandbox.md §1).
ADD --checksum=sha256:63b72da2f5e88655522dc21477de549f238a2f40546a69ce4e0fce7e78654035 \
  https://github.com/extism/js-pdk/releases/download/v1.7.0/extism-js-x86_64-linux-v1.7.0.gz /fetch/extism-js.gz
ADD --checksum=sha256:2dc9c7813f5375db93d96ead4b78222fcc3e2677bbb832297af4797782a37489 \
  https://github.com/WebAssembly/binaryen/releases/download/version_133/binaryen-version_133-x86_64-linux.tar.gz /fetch/binaryen.tar.gz
# esbuild 0.28.2 (the pnpm catalog version): the registry tarballs whose sha512 `integrity` is in
# pnpm-lock.yaml; sha256 of the same bytes here. No install script runs (none is needed: the
# platform binary is its own package).
ADD --checksum=sha256:e045f94c235c7adc50e77ba2a579c7bec41b496b6b47c3a7845f7c1e19959a88 \
  https://registry.npmjs.org/esbuild/-/esbuild-0.28.2.tgz /fetch/esbuild.tgz
ADD --checksum=sha256:9573bb2233aab0f9ea7647d5cca9726113cc1768de61d66b17267f4db84488f6 \
  https://registry.npmjs.org/@esbuild/linux-x64/-/linux-x64-0.28.2.tgz /fetch/esbuild-linux-x64.tgz
# libatomic1, which the official Node binary links and the distroless base lacks. sha256 from the
# signed trixie Packages index (`apt-cache show libatomic1`, version 14.2.0-19).
ADD --checksum=sha256:212b399aae2f7299203d261a57e49372e09565a9a5ea971905f94a3960366c05 \
  https://deb.debian.org/debian/pool/main/g/gcc-14/libatomic1_14.2.0-19_amd64.deb /fetch/libatomic1.deb
# libfaketime (0.9.10+2024-06-05+gba9ed5b2-0.6, same index): the compile step preloads it into
# extism-js to freeze the clock Wizer exposes to the guest engine during pre-initialization, which
# (with deterministic randomness) makes guard modules bit-for-bit reproducible
# (docs/phase3/build-worker.md, "Reproducibility").
ADD --checksum=sha256:4ecb98d7f6149e4c297a5946c4fa231a1b794d203053962e295dd3a18a47f269 \
  https://deb.debian.org/debian/pool/main/f/faketime/libfaketime_0.9.10+2024-06-05+gba9ed5b2-0.6_amd64.deb /fetch/libfaketime.deb

# The guest SDK: guest-side modules (bundled into every guard) and the build scripts that run
# esbuild, extism-js and wasm-opt (packages/guest-sdk/src/build). Tests are not copied.
COPY packages/guest-sdk/src/ /stage/opt/eachform/guest-sdk/src/
# The step wrapper every build container runs as its entrypoint (bounded.sh: an in-container
# wall-clock limit that holds even when the worker is gone).
COPY infra/build-worker/bounded.sh /stage/opt/eachform/bin/bounded

RUN set -eu; \
  A=/stage/opt/eachform; \
  mkdir -p "$A/node/bin" "$A/bin" "$A/extism-js" "$A/binaryen/bin" \
    "$A/node_modules/esbuild" "$A/node_modules/@esbuild/linux-x64" \
    /stage/usr/bin /stage/usr/lib/x86_64-linux-gnu /tmp/x; \
  tar -xzf /fetch/node.tar.gz -C /tmp/x node-v26.14.0-linux-x64/bin/node; \
  cp /tmp/x/node-v26.14.0-linux-x64/bin/node "$A/node/bin/node"; \
  gunzip -c /fetch/extism-js.gz > "$A/extism-js/extism-js"; \
  tar -xzf /fetch/binaryen.tar.gz -C /tmp/x binaryen-version_133/bin/wasm-opt binaryen-version_133/bin/wasm-merge; \
  cp /tmp/x/binaryen-version_133/bin/wasm-opt /tmp/x/binaryen-version_133/bin/wasm-merge "$A/binaryen/bin/"; \
  tar -xzf /fetch/esbuild.tgz -C "$A/node_modules/esbuild" --strip-components=1; \
  tar -xzf /fetch/esbuild-linux-x64.tgz -C "$A/node_modules/@esbuild/linux-x64" --strip-components=1; \
  dpkg-deb -x /fetch/libatomic1.deb /tmp/x/libatomic; \
  cp -P /tmp/x/libatomic/usr/lib/x86_64-linux-gnu/libatomic.so.1* /stage/usr/lib/x86_64-linux-gnu/; \
  dpkg-deb -x /fetch/libfaketime.deb /tmp/x/faketime; \
  mkdir -p "$A/faketime"; \
  cp /tmp/x/faketime/usr/lib/x86_64-linux-gnu/faketime/libfaketime.so.1 "$A/faketime/"; \
  cp /usr/bin/dash /stage/usr/bin/sh; \
  # GNU timeout (coreutils, links only libc) for bounded: PID 1 of every build container.
  cp /usr/bin/timeout "$A/bin/timeout"; \
  # The extracted binaries must be exactly the ones toolchain.ts pins (it re-checks them at run time).
  printf '%s  %s\n' \
    bf15c04c89976431fd05f285e2d20c0f4de379308699be394097fac8321bc377 "$A/extism-js/extism-js" \
    8f25e9fd5db0fc5f210003aaa432922feb2e52d309e430def2f929e34da9466b "$A/binaryen/bin/wasm-opt" \
    4b55992e09b833bcc6719dbc0540783dfdb05dba319c03eb1059ade20211c957 "$A/binaryen/bin/wasm-merge" \
    | sha256sum -c -; \
  grep -q "bf15c04c89976431fd05f285e2d20c0f4de379308699be394097fac8321bc377" "$A/guest-sdk/src/build/toolchain.ts"; \
  grep -q "8f25e9fd5db0fc5f210003aaa432922feb2e52d309e430def2f929e34da9466b" "$A/guest-sdk/src/build/toolchain.ts"; \
  grep -q "4b55992e09b833bcc6719dbc0540783dfdb05dba319c03eb1059ade20211c957" "$A/guest-sdk/src/build/toolchain.ts"; \
  # Node runs the SDK's .ts files directly (type stripping) as ES modules.
  printf '{"type":"module"}\n' > "$A/guest-sdk/package.json"; \
  # guest-sdk digest: sha256 of the `sha256sum` listing of every SDK file, sorted by path.
  sdk=$(cd "$A/guest-sdk" && find . -type f | LC_ALL=C sort | xargs sha256sum | sha256sum | cut -d' ' -f1); \
  printf '{"protocol":1,"node":"26.14.0","extism-js":"1.7.0","binaryen":"133","esbuild":"0.28.2","libfaketime":"0.9.10","guest-sdk":"sha256:%s"}\n' "$sdk" \
    > "$A/toolchain.json"; \
  # Read-only for everyone; nothing in the image is writable at run time (and the root is
  # mounted read-only anyway).
  chown -R 0:0 /stage; \
  find /stage -type d -exec chmod 0555 {} +; \
  find /stage -type f -exec chmod a-w,a+r {} +; \
  chmod 0555 "$A/node/bin/node" "$A/extism-js/extism-js" "$A/binaryen/bin/wasm-opt" \
    "$A/binaryen/bin/wasm-merge" "$A/node_modules/@esbuild/linux-x64/bin/esbuild" /stage/usr/bin/sh \
    "$A/bin/timeout" "$A/bin/bounded"; \
  rm -rf /tmp/x

# --- run: distroless, no package manager ----------------------------------------------------------
# glibc, libgcc and libstdc++ only, non-root user 65532 (same base and digest as infra/runtime).
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2
COPY --from=fetch /stage/ /
# The SDK's build resolves the compilers from these directories (never PATH) and hash-checks them.
ENV EACHFORM_GUEST_EXTISM_JS_DIR=/opt/eachform/extism-js \
  EACHFORM_GUEST_BINARYEN_DIR=/opt/eachform/binaryen \
  PATH=/opt/eachform/node/bin:/usr/bin \
  HOME=/tmp \
  TMPDIR=/tmp
LABEL org.opencontainers.image.title="eachform-build-worker" \
  dev.eachform.toolchain="/opt/eachform/toolchain.json"
USER 65532:65532
WORKDIR /tmp
# The worker runs two steps per build, each in a fresh container: `node` bundles the guards with
# the SDK (`bundleGuard`), then `sh` runs extism-js and wasm-opt on the bundles (with the clock
# frozen and randomness fixed). `-p` prints /opt/eachform/toolchain.json. The worker always
# overrides the entrypoint with /opt/eachform/bin/bounded SECONDS PROGRAM, which bounds the step
# from inside the container.
ENTRYPOINT ["/opt/eachform/node/bin/node"]
