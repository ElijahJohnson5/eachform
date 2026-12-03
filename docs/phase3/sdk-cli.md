# Phase 3: server SDK outage bypass and the `adaptive` CLI (P3-S)

**Date:** 2026-12-03 · **Branch:** `wp/p3s-sdk-cli` · **Spec:** §4.1, §8, §10 · **Contracts:**
[phase3-shared-contracts.md](../plans/phase3-shared-contracts.md) §5, §8, §10 and
[protocol/README.md](../../protocol/README.md) (Installations, Signatures, Control-plane API
bodies) · **ADRs:** 0006, 0008, 0010

## Server SDK: the installation index and the outage bypass

Opt-in with `installationIndex: { trustRoot, environmentId, refreshIntervalMs?, clock? }` on
`createAdaptiveServer`, or `installationIndexFromEnv()` (`ADAPTIVE_TRUST_ROOT`: a trust-root file
or inline JSON; `ADAPTIVE_ENVIRONMENT_ID`). Without it nothing changes: every outage fails closed
and the SDK never calls the index endpoint. Host documentation:
[packages/server-sdk/README.md](../../packages/server-sdk/README.md), "Runtime outages and the
signed installation index".

**Caching.** After the construction warm-up, whenever the runtime reports a generation newer than
the cached index (guard outcomes, slot resolutions, `runtimeHealth()`), and every
`refreshIntervalMs` (default 60 s; an unref'd interval, stopped by `close()`), the SDK calls the
signed `GET /v1/installation-index` (request HMAC, response MAC). It keeps the envelope only if
`verifyEnvelope('adaptive/installation-index', body, trustRoot, now)` succeeds, the payload names
the SDK's `appId`, `environment` and `environmentId`, and both the index lease (`notAfter`) and
the signing certificate are valid now. A lower generation than the cached one is ignored
(`stale`). The SDK also tracks the highest generation the runtime has reported; the
unauthenticated health probe may only raise it, which only narrows the bypass. The cache is in
memory only.

**The rule, exactly as implemented** (`guard.ts` `outageKind`, `installation-index.ts`
`InstallationIndexCache.check`). A guarded operation proceeds without a runtime decision iff:

1. the runtime call failed with an outage (`outage.kind` in brackets): no connection
   (`runtime_unreachable`), no complete answer before the deadline (`timeout`), an HTTP `5xx`
   other than the runtime's own **authenticated** `503 installation_state_unknown`
   (`runtime_rejected`), or a `200` without a valid MAC (`unauthenticated_response`). Not outages: `cancelled`, every `4xx`, `response_too_large`, any MACed `200` (so
   `unavailable` outcomes, including `snapshot_expired` and `state_unknown`, stay denials);
2. a verified index is cached, and `certificate.notBefore ≤ now < min(index.notAfter,
   certificate.notAfter)` (with the injected or system clock);
3. `index.generation ≥` the highest generation seen from the runtime;
4. `indexHasGuard(index, tenantId, hook)` is `false`.

Then the decision is `{ allowed: true, outcome: 'allowed', source: 'installation-index',
generation, reasons: [], traceId, outage: { kind, detail } }` and the SDK logs
`adaptive.guard.outage_bypass` (`warn`; `hook`, `tenant`, `generation`, `traceId`, `kind`,
`detail`). Otherwise the `unavailable` decision is unchanged except that its `detail` ends with
`; no outage bypass: no_index | index_expired | index_older_than_seen | tenant_has_guard`.

**Runtime states.** `unavailable` with `snapshot_expired` or `state_unknown` is a denial for every
tenant (no bypass) and is logged with a sentence that says what it means and what to check.
`runtimeHealth()` reports `mode`, `state` (`active` when a Phase 1/2 runtime reports a known
state), `generation`, `notAfter` and, with the bypass configured, `installationIndex`
(`generation`, `notAfter`, `highestSeenGeneration`, `usable`, `lastRefresh`); `healthy` is false
unless the state is `active`, and `adaptive.runtime.state` is logged for `expired`/`unknown`.

**API changes for hosts** (all additive except one type):

| Change                                                                                                                         | Where                      |
| ------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| `installationIndex` option; `installationIndexFromEnv()`, `INSTALLATION_INDEX_ENV`                                             | `@adaptive/server`         |
| `refreshInstallationIndex()`, `installationIndexStatus()`, `close()`                                                           | `AdaptiveServer`           |
| `IndexAllowedDecision`; `AllowedDecision` is now `RuntimeAllowedDecision \| IndexAllowedDecision`                              | `@adaptive/server` types   |
| `RuntimeHealthReport` (reachable) gains `mode`, `state`, `generation`, `notAfter`, `installationIndex?`                        | `@adaptive/server` types   |
| `RuntimeCallFailure.runtimeError` (internal)                                                                                   | runtime client             |
| Fake runtime: `generation`, `health`, `installationIndex`, `outage`; `createTestSigningAuthority()`, `testInstallationIndex()` | `@adaptive/server/testing` |
| `useManualDeadlines()`, `useRealDeadlines()`, `ManualClock` (T1's deadline clock, for host timeout tests)                      | `@adaptive/server/testing` |

**Tests** (`packages/server-sdk/src/installation-index.test.ts`, 36, injected index clock and
T1's manual deadline clock, real SLH-DSA signatures from test keys signed once per file): bypass for a proven guardless tenant under each
outage kind, with its audit event; denial for a tenant with a guard; 401, 400 and authenticated
`503 installation_state_unknown` are not outages; a runtime that is up always decides; no trust
root means no bypass and no index request; index missing (404), lease ended, certificate expired
within the lease, expired on arrival, another environment id or name, another app, an untrusted
root, a tampered payload and non-envelope bytes all deny; an index older than a generation seen in
an outcome or in health denies; an older index never replaces a newer one; a newer generation in
an outcome or a slot resolution triggers a refresh; the periodic refresh and `close()`;
`snapshot_expired`/`state_unknown` deny and are reported by health; configuration and environment
parsing. `manual-deadlines.test.ts` drives a guard deadline through `@adaptive/server/testing`
only.

**After merging main (T1).** The refresh call's deadline and the re-trigger rate limit use T1's
`deadlineClock()`, which the runtime client compares deadlines against; the lease and certificate
checks keep the index's own `clock` option, since they compare with signed wall-clock timestamps.
The hung-runtime test holds the call and advances the manual clock instead of waiting.

**Residual risks.** In-memory cache only: a host process that (re)starts during a runtime outage
fails closed for everyone. A guard installed while the SDK cannot observe the new generation is
not enforced for that tenant during an outage until the cached index's `notAfter` (the lease, the
same window ADR-0008 accepts for an offline runtime). Anyone who can make the runtime unreachable
can trigger the bypass, but only for tenants the signed index proves guardless; anyone who can
answer health can disable the bypass (fail closed).

## The `adaptive` CLI

Reference: [packages/cli/README.md](../../packages/cli/README.md).

Commands: `login`, `logout`, `contracts push|activate`, `feature push`, `build start|status`,
`release approve`, `install`, `disable`, `rollback`, `installations list`; flags `--api-url`,
`--ca-file`, `--allow-plain-http`, `--timeout`, `--json`; settings from flags, then
`ADAPTIVE_API_URL` / `ADAPTIVE_TOKEN` / `ADAPTIVE_CA_FILE`, then the 0600 config file. Tests:
`packages/cli/src/cli.test.ts` (37, against an in-test fake of `/api/v1`),
`source-bundle.test.ts` (12) and `bin.test.ts` (1: the executable with its stdout closed).

**Smoke against the real management app** (2026-12-03, after merging main 77f5e6e; own stack
`adaptive-p3s`: Postgres 54530, S3 8530, management 8531, recreated empty; a local `APP_KEY` as
`mise run bootstrap` writes it). Tokens went to 0600 files and were never printed.

```sh
mise run infra:up
mise run management:seed     # environment 01a23d9e-882d-755c-9ed1-7786401598b5; 4 tokens to files
mise run management:serve    # signing with the online key key_id="dev-online" not_after=2027-03-03T20:35:54Z roots=1
mise run management:work     # publishes snapshots (outbox)
target/debug/adaptive-build-worker run --control-plane http://127.0.0.1:8531 \
  --credential-file <file> --worker-id p3s-worker-1    # image adaptive-build-worker:dev c1e26a3d…
adaptive …                   # node --conditions=@adaptive/source packages/cli/src/bin.ts; one XDG_CONFIG_HOME per user
```

The contract is the reference app's with `appId` `fieldservice`. The reference file itself
(`app_fieldservice`) is refused locally: "is for app app_fieldservice, environment development;
this pushes to fieldservice/development".

| Step                                                                                                  | Result                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `login --api-url http://127.0.0.1:8531 --token-stdin` (engineer, publisher)                           | exit 0; `config.json` mode 600 in a 700 directory                                                                                                                                          |
| `login` with an unknown token / the runtime token                                                     | exit 1, "rejected the token" / "not a CLI token", trace id printed, nothing saved                                                                                                          |
| any command with `--api-url http://example.com`                                                       | exit 1, "refusing plain http to example.com" (no request)                                                                                                                                  |
| `contracts push contract.json --app fieldservice --env development` (twice)                           | "registered contract sha256:b6dbaf69…6eca3", then "already registered"                                                                                                                     |
| `contracts activate <digest>` as engineer, then as publisher                                          | engineer: HTTP 403 with the role hint and trace id; publisher: activated                                                                                                                   |
| `feature push examples/features/installation-compliance --app fieldservice` (twice)                   | revision 1, `sha256:08d9464f…4b1a`, 9 files, the off-layout paths listed; second push "unchanged"                                                                                          |
| `release approve <queued build>` with and without `--digest`                                          | exit 1 "only a succeeded build can be approved"; exit 2 "--digest is required"                                                                                                             |
| `build start … --revision 1`, then `build status <id> --wait`                                         | queued → leased → succeeded; validate 28 ms, compile 6 182 ms, test 8 ms; 8 tests passed; reproducible; artifact `sha256:bcd2ea23…fcbfd`                                                   |
| `release approve <id> --digest <wrong>` / as engineer                                                 | exit 1 "digest mismatch … Nothing was approved" (no POST) / HTTP 403                                                                                                                       |
| `release approve <id> --digest <artifact> --trust-root target/dev-keys/trust-root.json`               | approved; envelope `sha256:66fbc5d2…0309`, key `dev-online`, root `dev-root`; `adaptive-keytool verify --type artifact` on the returned envelope gives the same object and envelope digest |
| `install tenant-a installation-compliance … --artifact <artifact> --grant … --collection inspections` | engineer: 403; publisher: enabled, 1.1.0, grants sorted and de-duplicated, observed "not acknowledged by a runtime yet"                                                                    |
| revision 3 (version 1.2.0): `build start --wait`, approve, install                                    | succeeded (compile 4 309 ms), artifact `sha256:58619679…5522`, envelope `sha256:b04d3a4a…555d`; installed with rollback target 1.1.0                                                       |
| `rollback tenant-a installation-compliance … --reason …`                                              | back to 1.1.0 (`sha256:bcd2ea23…`), rollback target 1.2.0. Earlier, with no previous artifact: HTTP 409 "There is no previous artifact to roll back to."                                   |
| `disable tenant-a …` / `disable tenant-zz …`                                                          | disabled / HTTP 422 "The tenant is not mapped in this environment."                                                                                                                        |
| revision 5 with a syntax error, `build start --wait`                                                  | failed: `compile.rejected: Unexpected ";"` at `hooks/before-complete.ts:64`; exit 1                                                                                                        |
| `feature push` with a 300 KB `NOTES.md`                                                               | exit 1 locally, "NOTES.md is larger than 262144 bytes" (the server's 422 is covered by the fake-server tests)                                                                              |
| `installations list --app fieldservice --env development`                                             | no such API route: the web fallback answers 404 `{"message":"Not Found"}` (500 without `APP_KEY`); the CLI names both causes                                                               |

Two CLI fixes came out of this smoke: the installations-list message above, and an unhandled
EPIPE crash when the output was piped to `head -1` (now a quiet exit, like SIGPIPE).

**SDK against the real index.** The index from `GET /api/v1/runtime/snapshots/latest` was
generation 1: the seven outbox messages coalesced, and `tenants: {}` because tenant-a ended
disabled. Served through the fake runtime, with `installationIndexFromEnv({ ADAPTIVE_TRUST_ROOT:
'target/dev-keys/trust-root.json', ADAPTIVE_ENVIRONMENT_ID })`: refresh `stored`, generation 1;
runtime unreachable → tenant-a `allowed`, `source: 'installation-index'`, `outage.kind:
'runtime_unreachable'`. With another environment id: refresh `rejected` (`wrong_environment`),
and the same call is denied with `; no outage bypass: no_index`. A real runtime serving the index
is P3-R's.

## Requests to other packages

- **P3-M (management):** `GET /api/v1/apps/{app}/environments/{env}/installations` returning
  `{ "installations": [installation-state, …] }` (desired vs observed; `adaptive installations
  list` is written against it and explains its absence today). A cheap identity route such as
  `GET /api/v1/me` (user, organization, scopes, expiry) would replace the CLI's login probe
  (`GET /api/v1/builds/<impossible id>` → `404`). API 404s all read `{"message":"Not Found"}`, so
  a client cannot tell an unknown app from an unknown environment or a missing route; an `error`
  code or a resource name in the body would let the CLI say which.
- **P3-R (runtime):** serve `GET /v1/installation-index` as specified (signed request, MACed
  response, `404` when there is none) and report `mode`, `state`, `generation`, `notAfter` in
  health. The SDK treats an authenticated `503 installation_state_unknown` as a denial, not as an
  outage; managed mode should answer `200 unavailable state_unknown` as §10 says.
- **P3-E / reference app:** the reference contract's `appId` is `app_fieldservice`, but the
  management app requires it to equal the app slug (`fieldservice`); the smoke registered a copy
  with `appId: "fieldservice"`. Wiring `installationIndexFromEnv()` into the reference app is
  P3-E's (it needs the trust root from `mise run keys:dev` and the environment id).
- **P3-U (management UI):** the integration guide now shows the shipped SDK settings
  (`ADAPTIVE_TRUST_ROOT`, `ADAPTIVE_ENVIRONMENT_ID`, `installationIndex: installationIndexFromEnv()`)
  and CLI commands, with a new `environmentId` page prop (`integration_guides.rs`); the runtime
  flags were left to P3-R.
- **Protocol:** none.
