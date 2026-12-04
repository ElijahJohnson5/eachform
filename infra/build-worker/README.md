# Build-worker image

`eachform-build-worker` (`crates/build-worker`) compiles untrusted feature source. It never runs
the compiler itself: every build runs in a **fresh container of this image** with no network, a
read-only root filesystem, no capabilities and CPU, memory, pids and time limits. The flags and
the reasons for each are in [docs/phase3/build-worker.md](../../docs/phase3/build-worker.md).

```sh
mise run build-worker:image   # builds eachform-build-worker:dev and prints its image id
```

## What is in the image

| Path                                       | What                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------ |
| `/opt/eachform/node/bin/node`              | Node.js 26.14.0 (official linux-x64 build, only the `node` binary: no npm, corepack) |
| `/opt/eachform/extism-js/extism-js`        | extism-js 1.7.0 (QuickJS + Wizer)                                                    |
| `/opt/eachform/binaryen/bin/wasm-opt`      | Binaryen 133 `wasm-opt` and `wasm-merge` (static)                                    |
| `/opt/eachform/node_modules/esbuild`       | esbuild 0.28.2 and its `@esbuild/linux-x64` binary                                   |
| `/opt/eachform/guest-sdk/src`              | `packages/guest-sdk/src` without tests: guest-side SDK and the guard build scripts   |
| `/opt/eachform/toolchain.json`             | Versions and the guest SDK digest; the worker records them in each artifact          |
| `/usr/bin/sh`                              | Debian's `dash`: the SDK's build applies `ulimit` through `/bin/sh`                  |
| `/usr/lib/x86_64-linux-gnu/libatomic.so.1` | libatomic1 14.2.0-19, which the Node binary links                                    |
| `/opt/eachform/faketime/libfaketime.so.1`  | libfaketime 0.9.10: freezes the clock of the compile step (reproducible modules)     |

The base is `gcr.io/distroless/cc-debian13:nonroot` (glibc, libgcc, libstdc++; no package
manager), pinned by digest like `infra/runtime`. A `debian:trixie-slim` stage, also pinned by
digest, only unpacks the downloads.

## Pinning

- **Downloads:** every file is fetched with `ADD --checksum=sha256:…`, which fails the build on
  any mismatch. Sources of the hashes: Node's `SHASUMS256.txt`, the extism-js and Binaryen
  releases' `.sha256` files (also in `docs/phase0/sandbox.md` §1), the npm registry tarballs whose
  sha512 `integrity` is in `pnpm-lock.yaml`, and the signed Debian trixie `Packages` index for
  libatomic1.
- **Compiler binaries:** after extraction, `extism-js`, `wasm-opt` and `wasm-merge` are checked
  against the hashes in `packages/guest-sdk/src/build/toolchain.ts`, and the SDK checks them
  again before every build (`EACHFORM_GUEST_*_DIR` point at `/opt/eachform`).
- **The image itself is reproducible:** the task builds with `SOURCE_DATE_EPOCH=0`, no provenance
  attestation and rewritten layer timestamps. Two `--no-cache` builds on 2026-12-03 gave the
  bit-identical tarball and image id
  `sha256:c1e26a3d2b61cbf26e2a85960e000f92a0668a258b879ab1682bf5e3e1b894fe`.
- **No `# syntax=` directive:** it would fetch an unpinned Dockerfile frontend; the frontend
  built into Docker Engine 25+ supports `ADD --checksum`.

Updating a tool means updating `mise.toml`/`mise.lock` (or the pnpm catalog), `toolchain.ts`,
this Dockerfile and `toolchain.json` together. Only linux/amd64 is built for now; arm64 needs its
own archive, libatomic1 and libfaketime checksums.

## Run-time contract

Each build runs two fresh containers of this image (`crates/build-worker/src/pipeline.rs`):

1. **Bundle:** the entrypoint (`node`) runs a short module that calls the SDK's `bundleGuard`
   (`/opt/eachform/guest-sdk/src/build/build-guard.ts`) for each guard: imports are confined to
   `@eachform/guest` and relative `.ts` files under `/src`, and esbuild runs in its own limited
   subprocess. It writes `/out/<name>.js`.
2. **Compile:** `/usr/bin/sh` runs extism-js (QuickJS + Wizer, which executes the guard's
   top-level code) and wasm-opt on the bundles exactly as the SDK's `buildGuard` does, writing
   `/out/<name>.wasm`. This step preloads libfaketime with a frozen clock, runs under
   [seccomp-compile.json](seccomp-compile.json) (Docker's default profile from moby/profiles
   `9ee3204`, Apache-2.0, with `getrandom` failing with `ENOSYS`) and gets `/dev/zero` as
   `/dev/urandom`, so the Wizer snapshot does not capture the time or entropy and the module is
   bit-for-bit reproducible.

`-p` prints `toolchain.json`. The input is mounted read-only at `/src`; `/out` is the only
writable bind mount. `/tmp` and the build user's home are size-limited `tmpfs` mounts (extism-js
keeps a Wasmtime cache in `$HOME/.cache`).
