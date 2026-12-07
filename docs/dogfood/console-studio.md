# Studio in the Console (DF-8a done, DF-8b to do)

**Plan:** `docs/plans/console-dogfood-plan.md` (DF-8) · **Decision:** ADR-0044 §4 · **Before:**
`console-host.md` (DF-7a, the Console as a host).

DF-8a gave a Rust host everything Studio needs without a TypeScript backend. DF-8b mounts it in
the Console. This note is what DF-8b starts from.

## What exists (DF-8a)

| Piece           | Where                                           | What it does                                                                                                                                     |
| --------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Studio relay    | `crates/server-sdk/src/studio/`                 | `{base}/studio/...` on `handle` / `handle_streaming`, enabled by `.studio(StudioOptions)`. Same browser behavior as the TS relay (`studio.json`) |
| Engine process  | `packages/authoring/src/serve/`, `packages/cli` | `eachform authoring serve`: the authoring engine over loopback, signed requests, MAC'd answers, bounded turns read by long poll                  |
| Conformance     | `protocol/fixtures/host-sdk/studio.json`        | 48 cases: refusals, `canPublish`, error mapping, turn events, live preview; TS and Rust runners both pass                                        |
| End-to-end test | `crates/server-sdk/tests/studio_engine.rs`      | The Rust relay drives a real engine process from blank to a saved draft, streamed, against a fake control plane                                  |

The split, the engine API and the differences from the TS relay are in `crates/server-sdk/README.md`
("Studio") and `packages/cli/README.md` ("Studio authoring").

## What DF-8b needs to decide and build

**Author resolution.** `resolve_author` gets the request the SDK sees, and the adapter strips
`orgs/{org}` from the path before that. Put what the adapter resolved (the organization, or the
whole membership) in a request extension; the relay hands the same extensions to `resolve_author`
for a turn's later calls. Return `None` for a guest, a non-member or a missing organization, like
the slot route's `404`. The relay refuses any context without the role `admin`
(`studio_author_required`, as the TS relay), and the control-plane session it opens says
`role: "admin"`. Console roles are `owner`, `engineer`, `publisher` and `viewer`, so the author
context needs `admin` **in addition to** the membership role: preview reads run with this context
through the Console's own authorizers, which check the membership role. Proposed: owners and
engineers author, viewers never do.

**The `canPublish` rule.** `can_publish` gates the bootstrap's publish button and is re-checked
on every publish, restore and turn off/on. Proposed: `owner` and `publisher` (check it against
who may approve publications in the Console before settling it). D5 still applies: the Console's own publish policy
starts at "review", so a Studio publish goes to the Reviews inbox.

**The drawer mount.** `@eachform/studio`'s `EachformStudioDrawer` in the Console layout, with
`endpoint: /api/eachform/orgs/{org}/studio` (its default is `/api/eachform/studio`). Render
`studio_instance_for(&context)` into the page props for `x-eachform-studio-instance`, so a page
rendered for one organization or user cannot act for another. The adapter must use
`handle_streaming` and pass `EachformBody` chunks through unbuffered (no compression), or turns
arrive only when they end. The adapter's 16 KiB body limit is too small for one request: an edit
(`POST …/ops`) may be up to 32 KiB, so allow 32 KiB on `studio/` paths.

**The engine process and its environment.** One `eachform authoring serve` beside management,
on loopback, given the Console's own contract and catalog (`--catalog`/`--contract`, or the
probe in `eachform.json`). Its pins must equal the Console's export digests or authoring is
reported unavailable. Settings, on the engine side: `EACHFORM_AUTHORING_KEYS`, the model
(`EACHFORM_AUTHORING_MODEL` and its key, or `scripted` with `EACHFORM_AUTHORING_SCRIPT` for e2e).
On the Console side (names to be chosen in DF-8b): the engine URL, key id and secret for
`StudioEngine`, and the control plane URL and Studio broker token for `StudioControlPlane`. Like
`EACHFORM_CONSOLE_FEATURES`, all of it is off and absent by default (D7); a half-configured Studio
should fail at startup. A mise task to run the engine locally is a root config change for DF-8b
to request.
