# ADR-0014: Local development runtime from a pinned dev kit

- **Status:** accepted for the internal trial; distribution beyond it is gated (see Decision 2)
- **Date:** 2026-12-03
- **Spec refs:** implementation plan §5.2 ("Guided setup and coding-agent workflow", "Deployment
  requirements by level"), §10; ADR-0003, ADR-0010

## Context

M2 slice 1 showed that an app outside the monorepo can integrate the SDKs at Level 1, but only
with the runtime built from the repo's Rust toolchain, five environment variables and a shared
secret copied by hand (`docs/phase0/m2-sdk-onboarding-trial.md`, F14–F17). Slice 2 replaced that
with a dev kit (runtime image archive, SDK tarballs, fixture, sha256 manifest) and
`eachform dev trust | up | down` (`docs/phase0/m2-slice2-onboarding.md`). It left five questions
about trust, platforms, distribution and lifecycle.

## Decision

1. **Trust stays explicit.** `eachform dev trust` records the kit's pins in `eachform.dev.json`;
   `eachform dev up` never records pins on its own. An app commits its pins once, so teammates
   start from the committed pins without running `trust`.
2. **Kit authenticity before install.** The internal trial keeps trust on first use. Before the kit
   is handed to anyone outside the internal trial, it must be verifiable against a trusted digest
   or signature **before `npm install`**: today every check in `dev up` runs after the tarballs
   are installed. The mechanism (a digest delivered out of band, or a signature) and the algorithm
   are deferred; any signature follows ADR-0010.
3. **amd64 only for now.** An arm64 kit is built and tested when the first Apple Silicon tester is
   lined up. `dev up` keeps refusing a platform mismatch.
4. **No registries yet.** The kit stays a local handoff until the handoff becomes the bottleneck.
   Before anything relies on public npm resolution, ownership of the `@eachform` npm scope must be
   verified; until then the template's `.npmrc` keeps the scope unresolvable.
5. **Startup stays explicit.** The dev runtime is a development process tied to a checkout. It is
   not restarted by Docker after a reboot; the developer runs `eachform:up` again.

## Alternatives considered

- Recording pins on the first `up`: one step fewer, but it hides the moment a kit becomes trusted
  and lets an unreviewed kit through on a teammate's first run.
- Signing the manifest now with SLH-DSA through the existing trust-root tooling: deferred, not
  rejected. It is premature while the kit only moves inside the internal trial.
- A container registry and a private npm registry now: removes the `file:` tarballs and the
  `node_modules` check, but adds infrastructure before the handoff is a measured problem.
- `restart: unless-stopped`, as in `infra/compose.runtime.yml`: suits a long-lived service, not a
  per-checkout development process.

## Consequences

- The template documents `trust` as a reviewed, committed change, like a lockfile update.
- Distribution beyond the internal trial is blocked on Decision 2, and public npm resolution on the
  `@eachform` scope check.
- macOS developers on Apple Silicon cannot use the kit until Decision 3's trigger.
- After a reboot the host fails to reach the runtime until `eachform:up` is run again.

## Verification

`mise run onboarding:smoke` (cold and prepared) exercises the explicit trust step, the pin
refusals, the platform check and explicit up/down; results in `docs/phase0/m2-slice2-onboarding.md`.
Decision 2 has no verification yet: it is a gate for later distribution.
