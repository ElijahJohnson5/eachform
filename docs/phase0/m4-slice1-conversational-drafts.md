# M4 slice 1: conversational draft authoring in Studio

Branch `wp/m4-conversational-drafts`, on `4f114e6` (`main`, after M3 slice 5's decisions). Not
committed by the implementing agent (the lead commits). Decision record:
[ADR-0023](../adr/0023-conversational-draft-authoring.md). Date: 2026-12-04. Toolchain: as pinned
in `mise.toml`, `rust-toolchain.toml` and `Cargo.toml`. New pinned npm dependency (through the
`catalog:`): `@anthropic-ai/sdk` 1.16.0 and `openai` 7.69.0 (used by `packages/cli` only).

## The design as built

| Layer           | What                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol        | `capability-catalog.schema.json`: top-level `roles` (name → `{description}` only, no other member: a declaration grants nothing) and `capability.roles`. Fixtures: 1 valid, 1 invalid (a role carrying `permissions`). Rust `types/plans.rs`, generated TS.                                                                                                                                                                                             |
| Server SDK      | `defineEachformServer({ roles })`; `catalog.roles` on resources, actions and page surfaces; `catalog.role_undeclared` warning (`catalog-roles.ts`). Behaviour-preserving split of `catalog.ts` into `catalog-options.ts`/`catalog-file.ts`. Studio relay: three authoring operations (`studio-authoring.ts`, `studio-authoring-relay.ts`), off unless the host passes an engine.                                                                        |
| Checker         | `packages/cli/src/plan/check-audience.ts`: `plan.audience.unknown_role` (error, catalogs that declare roles) and `plan.audience.excluded` (warning, a declared role the surface does not admit).                                                                                                                                                                                                                                                        |
| Authoring       | `packages/cli/src/authoring/` (exported as `@eachform/cli/authoring`): brief and self-contained schema, generic prompt, strict result parser, turn runner with bounded repair, conversation state machine and refusals, review and change list, preview model, engine, and the scripted, Anthropic and OpenAI adapters.                                                                                                                                 |
| Control plane   | Migration `2026_12_06_000000_create_studio_conversation_tables.rs` (`studio_conversations`, `studio_conversation_turns`, `studio_conversation_drafts`); `actions/studio_conversations.rs` (start/show/record with compare-and-set and bounds), `actions/studio_conversation_input.rs` (validation of stored turns and drafts); handlers and routes under the Studio session (`/api/v1/studio/conversations…`).                                          |
| Host (FieldOps) | Declares `technician`, `supervisor`, `admin` and which capabilities each is for; plans re-pinned to the new catalog digest; `src/server/studio-authoring.ts` builds the engine from the exported catalog and contract, the committed plans and the synthetic fixtures; Studio screen gets the conversation panel (`studio-authoring*.tsx`) beside the preview canvas (split out of `studio-preview.tsx`, behaviour-preserving); issue preview fixtures. |
| E2E             | `tests/e2e/src/studio-authoring.e2e.ts` (stack in `src/studio-authoring/stack.ts`), own control database `eachform_control_e2e_studio_authoring`, scripted adapter.                                                                                                                                                                                                                                                                                     |

Pins after this slice: catalog `sha256:d2634baa65541cd19da7c9cfe41378f53587ec8d4230ceaa0121adf20b2e8c35`,
contract `sha256:f492ce49c01329e0edbab630cb4ac15b494ccb1b6811057891d6035850108869` (unchanged).

### Where things run

```
browser ──(host session)──▶ FieldOps /api/eachform/studio/authoring/…   (server SDK relay)
                                │ tenant, actor from the host session; one Studio session per request
                                ├──▶ authoring engine (in the host process): brief → adapter → parse → checkPlan → lower → preview
                                │        └──▶ model provider (only for `anthropic` / `openai`)
                                └──▶ management /api/v1/studio/conversations…   (tenant-scoped storage, compare-and-set)
```

## What the model sees, and never sees

Sees (the brief, one JSON document with its own digest, identical for every adapter):

- the pins: feature id, base version and artifact/manifest digests, catalog and contract digests;
- the plan schema with every external `$ref` inlined (self-contained, 60 definitions, digest);
- the authorable capabilities only (page surfaces, resources, actions, collections' storage
  classes), their schemas, and relationships to authorable targets only;
- `roles`: the declared roles with descriptions, which roles each surface/resource/action is for,
  the permissions each capability needs, the access-class rule roles, and the statement that these
  are declarations and FieldOps decides every request;
- the base plan (the installed revision's plan, or the conversation's last valid draft);
- the feature's committed synthetic fixtures, labelled synthetic;
- the conversation so far (admin messages and Studio's replies), and on a repair the previous
  output (bounded to 24 KiB) with the parser's problems or the checker's diagnostics.

Never sees: credentials (broker token, Studio session, provider keys travel only in transport
headers), live records, the installation's grants or storage, other tenants, other features'
plans, host source, the control plane, or any tool. The system prompt is generic (no feature,
page, host or demo words; `loop.test.ts` asserts it).

## Adapter contract

`AuthoringAdapter { name; propose(request, signal): Promise<unknown>; onUsage? }`, with
`request = { system, brief: {document, digest}, conversation, message, repairs }`. One call per
attempt. The engine parses the answer strictly (`result.ts`):

| `kind`        | Required                                                                                                                                                              |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `clarify`     | `message` (the question), `about` (`role`, `value`, `other`); for `role`/`value` 2–8 `{value, label}` options; a `role` option must be a declared role; `notes` empty |
| `plan`        | `planJson`: the whole plan as JSON text ≤ 64 KiB; `message` (plain summary); `notes` (assumptions, parts left out and why); `about: none`, `options` empty            |
| `unsupported` | `message` (what cannot be done and why), `notes` (what was asked), `options` (supported alternatives, may be empty)                                                   |

Every member is present (unused ones empty), strings are bounded and free of control and bidi
characters. A plan is normalized to the conversation's pins, must keep the feature id, and must
pass `checkPlan`; up to 2 repairs (3 attempts) per turn, feeding back parser problems or checker
diagnostics (`code at pointer: message (instead)`). A provider error, timeout, refusal or
truncation fails the turn closed (`invalid`, reason `unavailable`). Shared contract suite:
`packages/cli/src/authoring/adapter-contract.test.ts` runs the same cases against all three
adapters.

| Adapter   | Selected by                                                             | Transport and output mechanism                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------- | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| scripted  | `EACHFORM_AUTHORING_MODEL=scripted`, `EACHFORM_AUTHORING_SCRIPT=<file>` | No network. First step whose `when.includes` phrases all appear (case-insensitive) and whose `attempt` matches; `patch` (RFC 6902 add/replace/remove) on the brief's base plan, or `raw` output. No match → `unsupported`.                                                                                                                                                                                                           |
| anthropic | `EACHFORM_AUTHORING_MODEL=anthropic`, `ANTHROPIC_API_KEY`               | `@anthropic-ai/sdk` 1.16.0, `beta.messages.stream(...).finalMessage()`, model `claude-opus-5-5` (or `EACHFORM_AUTHORING_ANTHROPIC_MODEL`), `thinking: adaptive`, `output_config: {effort: medium, format: json_schema}`, cached system prompt and brief, `stop_reason` refusal/max_tokens fail closed.                                                                                                                               |
| openai    | `EACHFORM_AUTHORING_MODEL=openai`, `OPENAI_API_KEY`                     | `openai` 7.69.0, `responses.create` (`baseURL` pinned to `https://api.openai.com/v1` so `OPENAI_BASE_URL` cannot redirect the key, no organization/project headers, `redirect: error`, answer ≤ 1 MiB, 120 s, 1 SDK retry), model `gpt-6.2-astra` (or `EACHFORM_AUTHORING_OPENAI_MODEL`), `instructions` + `input`, `text.format {type: json_schema, strict: true}`, `reasoning.effort: medium`, `store: false`, `prompt_cache_key`. |

OpenAI request shape, structured outputs (`text.format`, strict-mode rules: all members required,
`additionalProperties: false`, no `minLength`/`maxLength`), response `status`/`incomplete_details`,
`output[].content[]` `output_text`/`refusal`, and the default model were checked against
developers.openai.com on 2026-12-04 (the models page: "If you're not sure where to start, use
GPT-6.2 Astra", id `gpt-6.2-astra`). The SDK version and its client options (`apiKey`, `baseURL`, `timeout`,
`maxRetries`, `fetch`, per-request `signal`) and error classes were checked against the npm
registry entry for `openai` and the SDK's README the same day. Model ids from the environment must match
`^[a-z0-9][a-z0-9.-]{0,63}$`.

## Conversation state machine

States: `open` → `clarifying` | `previewing`. Before calling any model, the engine refuses
(`loop.ts`, checked in this order): `base_unknown` (the conversation's base plan is not one the
host knows), `not_installed` (the feature is no longer installed for the tenant), `stale_base`
(the installed artifact differs from the conversation's base), `stale_draft` (the request's
`expectedVersion` is not the conversation's version), `turn_limit` (20 requests). After the
model: `clarification` → `clarifying`; `draft` → `previewing` (draft version + 1); `unsupported`
and `invalid` → `previewing` if there is a draft, else `open`, and the draft is kept. The control
plane re-checks `stale_base`, `stale_draft` and `turn_limit` under `SELECT … FOR UPDATE` when it
saves the turn, so two windows racing cannot both write.

## Demo (FieldOps, scripted adapter)

1. Ada (tenant A admin) opens Studio, picks Equipment management and starts a conversation.
2. "Add a page that lists all out of service equipment for the shop leads." → Studio asks:

   > Who are your shop leads in FieldOps? A page can be opened only by people with one of
   > FieldOps' roles, and FieldOps opens feature pages for supervisors and admins. Which role
   > should see the out-of-service list?

   Options: "Supervisors: plan and oversee jobs and their crews", "Admins: administer the
   organization's FieldOps account".

3. She picks Supervisors → Draft 1 (Equipment management 1.1.0): a new page "Out-of-service
   equipment" for supervisors, listing equipment with status out of service. Preview as a
   supervisor shows the synthetic out-of-service sample only; as a technician, and as a
   supervisor at another organization, the page is blocked.
4. "Change the navigation label to Shop: out of service and show the serial number first." →
   Draft 2.
5. "Can supervisors text the customer from the new page?" → Studio answers:

   > Studio cannot add texting: FieldOps does not offer features a way to send text messages (SMS)
   > or any other message to customers, so no page can do it. Your draft is unchanged, and the
   > out-of-service page is still as previewed. A supported alternative is an internal
   > (staff-only) note on the job.

   Draft 2 stays.

6. Customer Issue tracking: "Show open high severity issues first in the issue queue." → Draft 1
   (1.2.0): a "High severity" view first in the issue queue, with a severity index.

No publish control is shown for drafts ("Drafts written with Studio cannot be published from here
yet."). Run it locally: `mise run infra:up`, then start the reference app with
`EACHFORM_AUTHORING_MODEL=scripted` and
`EACHFORM_AUTHORING_SCRIPT=apps/reference-field-service/eachform/authoring/studio-demo.script.json`
next to a management with Studio enabled for the tenant (as in the managed e2e stack).

### Refusals, verbatim

- Invalid answer (engine, after 3 attempts): "Studio's answer was not in a form it can use after
  3 attempts (…). Nothing was changed: your last valid preview is kept. Try asking for the change
  differently."
- Checker-invalid plan: "Studio's proposal did not pass the plan checks after 3 attempts (…).
  Nothing was changed: your last valid preview is kept. Try asking for the change differently."
- Provider unavailable: "Studio's authoring model did not answer (…). Nothing was changed: your
  last valid preview is kept."
- Stale draft (engine): "This conversation changed in another window (it is at version N; your
  request was based on version M). Nothing was changed and your last valid preview is kept.
  Reload the conversation and send your request again."
- Stale base (engine): "Your organization's installed {feature} changed after this conversation
  started from revision {v}. Studio does not move a draft onto a different revision: nothing was
  changed and your last valid preview is kept. Start a new conversation from the installed
  revision to continue."
- Turn limit: "This conversation has reached its limit of 20 requests. Your last valid preview is
  kept. Start a new conversation to continue."

## End-to-end coverage

`tests/e2e/src/studio-authoring.e2e.ts`, 6 tests, on the managed stack (management with its own
control database `eachform_control_e2e_studio_authoring`, build worker, runtime in managed mode,
the built reference app with `EACHFORM_AUTHORING_MODEL=scripted`, Postgres, S3, Chromium). The
script is the committed demo script plus test-only steps written by the stack
(`studio-authoring/stack.ts`): an answer that stays schema-invalid for all three attempts, and a
plan whose audience names `shop_lead` for all three attempts.

| Test                               | What it proves                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser: clarify, preview, refine  | Ada's request gets the role question with exactly the two declared roles as options; choosing Supervisors gives Draft 1 (1.1.0); the new page shows the synthetic out-of-service sample only (no live record); technician and other-organization previews are blocked; the change list names the new page; the navigation label refinement gives Draft 2; the texting request is answered as unsupported and Draft 2 stays; no publish control. |
| Invalid output keeps the draft     | Schema-invalid answers (3 attempts) → `invalid` turn, draft 1 kept; checker-invalid plans (3 attempts) → `invalid` turn with the `` `shop_lead` is not a role `` diagnostic, draft 1 kept, state `previewing`; a second window with an old `expectedVersion` → 409 `stale_draft`, nothing saved (version stays 4).                                                                                                                              |
| Customer Issue Tracking refinement | "Show open high severity issues first in the issue queue." → draft 1.2.0 with exactly two changes: the version and the issue-queue content (same adapter, same checker).                                                                                                                                                                                                                                                                        |
| Other tenant                       | Birch's admin gets a uniform 404 `not_found` for Acme's conversation id, a random id, and a turn on Acme's id; starting a conversation on a feature Birch has not installed is 409 `not_installed`.                                                                                                                                                                                                                                             |
| Live state unchanged               | After all of the above: control-plane installations, the runtime generation and the stored records are byte-equal to before; no publication request exists; the draft page's slug is 404 on the live pages endpoint.                                                                                                                                                                                                                            |
| Stale base                         | The provider installs 1.1.0 for tenant A: the conversation shows the stale notice and keeps draft 1; a new turn is 409 `stale_base` naming revision 1.0.0; a new conversation starts from 1.1.0.                                                                                                                                                                                                                                                |

Two defects found by the e2e (fixed, covered by unit tests): a Studio session is single-use, so a
turn's save now takes a fresh session for the same tenant and actor (`studio-authoring-relay.ts`);
and change detection compared JSON text, so a draft read back from Postgres `jsonb` (keys
reordered) showed spurious layout changes; it now compares canonical JSON (`review.ts`,
`review.test.ts`). The panel's feature list comes from the host (the features it has plans for),
because the control plane's Studio `features` list contains only features with provider offers.

## Real-model trials

Pending for both providers: no credentials are configured on the build machine
(`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `EACHFORM_AUTHORING_MODEL` and
`EACHFORM_AUTHORING_OPENAI_MODEL` unset, checked by name only, in the shell and in mise's
environment). No model was called. To run a trial (synthetic data only, time-boxed to 30 minutes
per provider, one conversation per feature):

1. `mise run infra:up`, then start the managed stack the way the e2e does, or run
   `mise run e2e:managed -- src/studio-authoring.e2e.ts` once with `E2E_VERBOSE=1` to see it work
   with the scripted adapter first.
2. Configure one provider in the shell that starts the reference app (never in a committed file):
   - Anthropic: `ant auth login   # or set ANTHROPIC_API_KEY`, then
     `EACHFORM_AUTHORING_MODEL=anthropic` (optional `EACHFORM_AUTHORING_ANTHROPIC_MODEL`, default
     `claude-opus-5-5`).
   - OpenAI: set `OPENAI_API_KEY`, then `EACHFORM_AUTHORING_MODEL=openai` (optional
     `EACHFORM_AUTHORING_OPENAI_MODEL`, default `gpt-6.2-astra`).
3. As Ada (tenant A admin), in Studio: start a conversation on Equipment management and send, in
   order, "Add a page that lists all out of service equipment for the shop leads.", the answer to
   any question, "Change the navigation label to Shop: out of service and show the serial number
   first.", "Can supervisors text the customer from the new page?". Then start one on Customer
   Issue Tracking: "Show open high severity issues first in the issue queue."
4. Record per turn: outcome kind, attempts (repairs), the checker diagnostics fed back, latency,
   and token usage (the engine reports `usage` to `onUsage`; Anthropic reports cache reads, OpenAI
   `cached_tokens`). Record whether the first answer clarified the role and offered only declared
   roles, and whether the texting request was `unsupported`. Do not record keys or headers.
5. Confirm afterwards that installations, generation and records are unchanged (as the e2e does).

## Commands and results

Strictly one after another, from the repo root, infra up. Baseline on `main` (4f114e6): check
clean (TS 3806, Rust 383, protocol features 70), refapp 133, management 154, e2e 77,
e2e:managed 46, onboarding smoke passing.

| Command                                                                                   | Exit | Result                                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mise run e2e:managed -- src/studio-authoring.e2e.ts` (development)                       | 1, 1 | 2/6 then 4/6 passing: found the single-use session on save, the feature list and the `jsonb` key-order defect (all fixed, see above)                                                                                                                                                        |
| same                                                                                      | 0    | 6/6                                                                                                                                                                                                                                                                                         |
| `mise run management:test` (run 1)                                                        | 100  | 6 passed, 12 failed of 18 started: every failure is Postgres "out of shared memory" in the per-test schema refresh (`DROP TABLE … CASCADE` of all tables, 16 processes at once); nextest stopped the run                                                                                    |
| `mise run management:test` (run 2, unchanged code)                                        | 0    | 157/157 (154 + 3 new)                                                                                                                                                                                                                                                                       |
| `mise run refapp:test`                                                                    | 0    | 133/133                                                                                                                                                                                                                                                                                     |
| `mise run e2e`                                                                            | 0    | 77/77                                                                                                                                                                                                                                                                                       |
| `mise run e2e:managed`                                                                    | 0    | 52/52 (46 + 6), first run, no retry needed, 555 s                                                                                                                                                                                                                                           |
| `packages/cli`: `vitest run src/authoring` (after the `openai` SDK switch)                | 0    | 71/71                                                                                                                                                                                                                                                                                       |
| `mise run e2e:managed -- src/studio-authoring.e2e.ts` (after the SDK switch, app rebuilt) | 0    | 6/6                                                                                                                                                                                                                                                                                         |
| `mise run onboarding:smoke`                                                               | 0    | passed (7 smoke checks, 8 negative/state checks)                                                                                                                                                                                                                                            |
| `mise run --continue-on-error check`                                                      | 1    | only `ts:fmt` fails, on the two untracked plan documents (`docs/eachform-self-service-implementation-plan.md`, `docs/plans/Final-implementation-plan-review.md`), left untouched; TS tests 3893 passed, 109 skipped; Rust 383; protocol features 70; lint, typecheck, deny, repo lint clean |

The `openai` SDK switch (user request, after the full e2e gates) touched only
`packages/cli/src/authoring/openai-adapter*.ts`, `packages/cli/package.json`, the catalog and the
lockfile; the scripted adapter the e2e suites use is unchanged. The management "out of shared
memory" run is a lock-table capacity limit of the compose Postgres (default
`max_locks_per_transaction` 64 × 100 connections), now closer to the edge with three more tables
and their indexes in every refresh.

## One-time changes

- Catalog digest changed (declared roles): every committed plan is re-pinned to
  `sha256:d2634baa…b2e8c35`; the contract digest is unchanged.
- New control-plane migration (forward-only): three tables for conversations.
- `@anthropic-ai/sdk` 1.16.0 added through the pnpm `catalog:`; the lockfile gains it,
  `standardwebhooks`, `@stablelib/*` (transitive, unused by our protocols) and the optional peer
  `@opentelemetry/api`. `openai` 7.69.0 added the same way (no dependencies; optional peers not
  installed). Both were added on the user's request to use the official SDK for each provider.
- `@eachform/cli` gains the `./authoring` export; the reference app depends on `@eachform/cli`
  (`workspace:*`) and its `tsconfig.json` references `packages/cli` and includes the plan and
  preview JSON files it imports.
- `mise.toml`: only the `e2e:managed` description and its control-database comment changed.

## Gaps

- **Host change needed for roles.** FieldOps had to declare its roles and say which capabilities
  each is for; without that, no clarifying question can offer real roles. Hosts that do not
  declare roles get no audience checking (as before).
- **Plan language.** Everything asked in the demo was expressible, except texting a customer (no
  capability; correctly unsupported). An index added by a draft is not shown in the change list
  (only fields are); an index change is not user-visible but is a storage change a reviewer may
  want to see.
- **Policy.** Model credentials live in the host process and the model call runs in the request
  (up to three attempts, 180 s budget). The plan (§5.4) puts generation in a worker off the
  request path with spend, token and retention limits per tenant, and needs retention and region
  decisions before any external provider sees tenant conversations. None of that exists yet.
  External tenant authoring stays disabled; drafts cannot be published.
- **Control-plane feature list.** Studio's `features` endpoint lists only features with provider
  offers; the panel uses the host's list of features it has plans for, and the control plane
  refuses features the tenant has not installed (`not_installed`).
- **Root config (requested, not changed):** `sdk:build` (used by `refapp:dev`) should also build
  `packages/cli`, which the reference app now imports.
- **Root config (requested, not changed):** raise the compose Postgres
  `max_locks_per_transaction` (for example `-c max_locks_per_transaction=256` in
  `infra/compose.yml`), or cap `management:test` parallelism, so the per-test schema refresh does not
  run out of lock slots (first `management:test` run above).
- **Real-model behaviour** is unmeasured (trials pending).
