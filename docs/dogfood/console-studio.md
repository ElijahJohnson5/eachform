# Studio in the Console (DF-8a and DF-8b done)

**Plan:** `docs/plans/console-dogfood-plan.md` (DF-8, decisions D5, D7, D8) · **Decision:**
ADR-0044 §4 · **Before:** `console-host.md` (DF-7a, the Console as a host).

An organization customizes its own Console from a drawer: owners and engineers open
**Customize**, describe a change, see it in place, and publish it into the Console's own publish
policy. DF-8a gave a Rust host the relay and the engine process; DF-8b mounts them in the Console.

## What exists (DF-8a)

| Piece           | Where                                           | What it does                                                                                                                                     |
| --------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Studio relay    | `crates/server-sdk/src/studio/`                 | `{base}/studio/...` on `handle` / `handle_streaming`, enabled by `.studio(StudioOptions)`. Same browser behavior as the TS relay (`studio.json`) |
| Engine process  | `packages/authoring/src/serve/`, `packages/cli` | `eachform authoring serve`: the authoring engine over loopback, signed requests, MAC'd answers, bounded turns read by long poll                  |
| Conformance     | `protocol/fixtures/host-sdk/studio.json`        | 68 cases: refusals, `canPublish`, `canDraft`, publishers and saved drafts, error mapping, turn events, live preview; TS and Rust both pass       |
| End-to-end test | `crates/server-sdk/tests/studio_engine.rs`      | The Rust relay drives a real engine process from blank to a saved draft, streamed, against a fake control plane                                  |

## Who (D8)

|                                                             | Owner | Engineer | Publisher | Viewer |
| ----------------------------------------------------------- | :---: | :------: | :-------: | :----: |
| Sees **Customize** and the drawer                           |  yes  |   yes    |    no     |   no   |
| `canDraft`: drafts (start, turns, edits, save), the prompt  |  yes  |   yes    |    no     |   no   |
| Reads saved drafts: the list, a draft read only, its page   |  yes  |   yes    |    yes    |   no   |
| `canPublish`: check and publish a draft, restore, off/on    |  yes  |   yes    |    yes    |   no   |
| **Customize** page under Settings (`/orgs/{org}/customize`) |  yes  |   yes    |    yes    | `404`  |

`apps/management/src/eachform/studio.rs`. The author is the session's user and their membership
of the organization the URL names, never anything the browser says. The adapter strips
`orgs/{org}`, so it hands the relay a `StudioCaller` request extension (user, organization, and
the request's Laravel context); `resolve_author` looks the membership up again on every call,
including a turn's later calls after the request is over, so a demotion takes effect on the next
call. Owners, engineers and publishers are Studio authors; `canDraft` is owner or engineer and
`canPublish` owner, engineer or publisher (DF-8c). The relay re-checks `canDraft` on every drafting
call (a new conversation, a turn and its status, events and stop, edits, `POST drafts`, a running
turn's preview) and refuses `403 studio_drafter_required`; Studio's bootstrap carries it, so a
publisher's Customize page shows no prompt and no **Change** (D8).

**Engineers draft, publishers ship (DF-8d).** Reading a saved draft is not drafting and checking
one is publishing. A publisher's Customize page starts with **Drafts waiting to be published**:
every draft of the organization that still refines what it runs (`GET authoring/conversations`,
the control plane's `GET /api/v1/studio/conversations`), with its version, when it was saved and
whether it is theirs (the control plane keeps actors as hashes, so a teammate is not named).
**Open** shows it read only, its changes and its preview, and **Publish** checks exactly that
version (`candidates` with `{ draftVersion }`; the relay refuses `409 stale_draft` if the draft
moved since) and requests it into the publish policy. The relay admits drafters and publishers to
the list, a conversation, its saved draft's preview and the draft's page
(`/orgs/{org}/custom/…?eachform-preview=…`), and only publishers to a check
(`studio_publisher_required`). `tests/console_studio_publishing.rs` runs it against a loopback
control plane and engine. The author context is the membership role, then
`admin` (the relay requires `admin`; the Console's own authorizers keep checking the membership
role, so live preview reads as the member). A signed-in non-member, an unknown organization and a
URL with no organization get the slot route's uniform `404`; a guest gets `403`.

## Configuration (D7)

On the Console's side (`apps/management/src/config/console_studio.rs`):

| Variable                                    | What                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------- |
| `EACHFORM_CONSOLE_STUDIO_ENGINE_URL`        | The engine, origin only (`http://127.0.0.1:8790`); plain `http:` to loopback only      |
| `EACHFORM_CONSOLE_STUDIO_ENGINE_KEY_ID`     | The key id the engine accepts (`EACHFORM_AUTHORING_KEYS` on its side)                  |
| `EACHFORM_CONSOLE_STUDIO_ENGINE_SECRET`     | That key's secret, lower-case hex, 32 bytes or more                                    |
| `EACHFORM_CONSOLE_STUDIO_CONTROL_PLANE_URL` | Where Studio sessions come from: this Console's own origin                             |
| `EACHFORM_CONSOLE_STUDIO_BROKER_TOKEN`      | A Studio broker of the `console` app's environment (`console:setup --studio` mints it) |
| `EACHFORM_CONSOLE_STUDIO_CA_FILE`           | Optional: the CA of an `https` control plane                                           |

| Features (`EACHFORM_CONSOLE_FEATURES`) | Studio settings | Result                                                                                   |
| -------------------------------------- | --------------- | ---------------------------------------------------------------------------------------- |
| off                                    | any             | No features, no Studio, no launcher; `studio/…` is `404`                                 |
| on                                     | none            | Features work; Studio does not exist (no launcher, no Customize page, `studio/…` `404`)  |
| on                                     | some            | Startup stops: "Studio is half-configured, `<names>` missing" (names only, never values) |
| on                                     | all             | Studio on: "Studio is on" logged with the engine URL                                     |

The secrets never reach a log, a page or a browser. On the engine's side: `EACHFORM_AUTHORING_KEYS`,
`EACHFORM_AUTHORING_LISTEN`, and the model (`EACHFORM_AUTHORING_MODEL` with its key, or `scripted`
with `EACHFORM_AUTHORING_SCRIPT`).

## Where it lives

| Piece            | Where                                                                                                                                                                                                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Relay route      | `any /api/eachform/orgs/{org}/studio/{*rest}` (`routes/web.rs`), 32 KiB bodies (other Eachform routes keep 16 KiB), `handle_streaming` with turns passed on unbuffered (`x-accel-buffering: no`, no content length)                      |
| Page props       | `eachform.studio` (`handle_inertia_requests.rs`): `{ endpoint, instance, canAuthor, canPublish, page }`, only while Studio is on and for D8's roles; `instance` is `studio_instance_for` the author context                              |
| Launcher         | `CustomizeLauncher` at the end of the header (`layouts/app-layout.tsx`); icon only below `sm`                                                                                                                                            |
| Drawer           | `ConsoleStudioDrawer` once per page in the authenticated layout (`components/eachform/console-studio.tsx`), drawn with the Console's components so a draft previews in place                                                             |
| Page mode        | `/orgs/{org}/customize` (`customizations.rs`, `pages/customize/Show.tsx`), "Customize" under Settings                                                                                                                                    |
| Draft pages      | `/orgs/{org}/custom/{path}?eachform-preview={conversation}` (`draft_pages.rs`, `pages/custom/Draft.tsx`): the draft's page at its real route, for those who draft or publish                                                             |
| Studio's chrome  | `console-studio.css`: Studio's `--ef-*` variables mapped onto the Console's (ink accent: violet stays reserved for what is cryptographically bound), light and dark from the Console's own theme switch                                  |
| Setup            | `console:setup --studio [--rotate-studio-broker]`: a Studio broker for the environment (minted once) and Studio on for the mapped tenants                                                                                                |
| Local engine     | `scripts/console-dev.sh` (`mise run console:dev`): `eachform authoring serve` on `127.0.0.1:$CONSOLE_STUDIO_PORT` (8790)                                                                                                                 |
| Scripted model   | `apps/management/eachform/studio/console-dev.script.json`: drafts "a page listing our applications"; anything else is answered "unsupported"                                                                                             |
| Preview fixtures | `apps/management/eachform/studio/console.preview.json`: synthetic applications and sample members; without them a new feature's build is refused (`no_fixtures`)                                                                         |
| Tests            | `tests/console_studio.rs` (D8, D7, 404s, body limits, page props), `tests/console_studio_publishing.rs` (a publisher ships an engineer's draft), `tests/console_setup.rs`, `console-studio.test.tsx` (launcher by role, drawer keyboard) |

`console:dev` settings: `CONSOLE_STUDIO=on|off` (default `on`), `CONSOLE_STUDIO_PORT`,
`CONSOLE_STUDIO_MODEL=scripted|anthropic|openai` (default `scripted`; a real model reads
`ANTHROPIC_API_KEY` or `OPENAI_API_KEY` from your environment), `CONSOLE_STUDIO_SCRIPT`. The
engine key and the broker token live in `target/console-dev/` (mode 0700), like the runtime's.

## Hand run (2026-12-06)

On a throwaway database and ports, beside another checkout. `mise run infra:up`, then
`mise run e2e:browsers` once, then:

```sh
# console:dev's environment on a separate database (eachform_control_df8b, owned by
# eachform_control), state dir and ports. The wrapper sets DATABASE_URL to that database,
# AWS_* from the root .env, the dev signing keys, and
#   CONSOLE_DEV_STATE=target/console-dev-df8b CONSOLE_STORAGE_ROLE=eachform_storage_df8b
#   MANAGEMENT_PORT=8174 CONSOLE_RUNTIME_PORT=7374 CONSOLE_STUDIO_PORT=8794 POSTGRES_SUPERUSER=postgres
# and runs: bash scripts/console-dev.sh   (what `mise run console:dev` runs)
CARGO_BUILD_JOBS=8 mise x -- run-console-dev.sh
# A tenant to customize: the dev seed (acme and its four roles, password `password`), then
# console:setup again so acme is mapped and Studio-enabled.
target/debug/management eachform:seed-dev
target/debug/management console:setup --owner owner@eachform.test --studio
# A build worker, so a publish can be checked.
target/debug/management build-worker:issue --operator df8b-hand-run --name df8b   # token to a file
target/debug/eachform-build-worker run --control-plane http://127.0.0.1:8174 \
  --credential-file target/console-dev-df8b/worker.token --allow-plain-http
```

Then, in Chromium (Playwright 1.65.1), as `owner@acme.test`:

1. **Customize** in the header opens the drawer ("Customize Eachform"). Publishers and viewers have
   no launcher; a publisher's Customize page opens, a viewer's is a `404`.
2. Described "A page listing our applications", called "Application directory", **Start**. The turn
   streamed (`POST …/turns`, `text/event-stream`) and Studio answered with the scripted plan:
   one page, `apps.list`, in the main menu.
3. **Preview** showed the draft drawn with the Console's components and real data (Field Service,
   `fieldservice`); "Open the draft's page in a new tab" opened
   `/orgs/acme/custom/app-directory?eachform-preview=…` inside the Console's layout, marked
   "Previewing draft".
4. **Publish** checked the draft (one build, `Completed(Succeeded)` on the worker), then listed
   every part of the change as needing review. Published: the drawer shows **Waiting for review**.
5. The provider (`owner@eachform.test`) sees it in the `console` app's **Reviews**: "Acme Field
   Software wants to publish Application directory 1.0.0".

**It went to review, not live.** The Console's own publish policy for `development` was then
**Review everything**, so no rule let a new feature or page go live on its own. Since DF-8c
`console:setup` sets **Recommended** (no action switched on, D5), so a new page within what the
Console exposes now goes live on its own; one that uses `features.addNote`, and any guard, still
waits for review (`apps/management/tests/console_setup_policy.rs`).

The first publish attempt was refused with `no_fixtures` ("FieldOps has no sample data for
Application directory, so a build of it cannot be reviewed."): the engine had no preview fixtures
for the Console. `console.preview.json` fixed it. Since DF-8c the engine names the host it is
given, or says "your provider" (`eachform authoring serve` gives none).

Screenshots of this run are not committed (they show seeded dev data only).

## Gaps

- **One origin.** `StudioOptions.allowed_origin` is a single origin; the Console uses the first of
  `EACHFORM_CONSOLE_ALLOWED_ORIGINS` (or `APP_URL`).
- **Session revocation mid-turn.** A turn's later calls re-check the membership, not the session.
- **Engine host name.** `eachform authoring serve` has no option for the host's name, so the
  Console's engine says "your provider" rather than "Eachform".
- **mise.** `console:dev`'s description should mention the engine; a `console:studio-engine` task
  is not needed while `console:dev` starts it.
