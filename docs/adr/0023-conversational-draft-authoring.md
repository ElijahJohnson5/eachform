# ADR-0023: Conversational draft authoring in Studio

- **Status:** accepted (reference slice, deterministic adapter); tentative for the real model
  providers, the in-request model call and the host-held model credential
- **Date:** 2026-12-04
- **Spec refs:** self-service plan §5.2 (Capability Catalog), §5.4 (authoring pipeline), §6
  (Studio UX: describe and clarify, preview and refine); ADR-0010, ADR-0015, ADR-0020

## Context

M4 starts model-assisted authoring. A tenant admin of a host (FieldOps) describes a change to an
installed Level 2/3 feature in ordinary language; Studio must ask when something is ambiguous
(above all, _who_ a page is for), propose a draft plan, check it with the same plan checker the
reviewed build uses, preview it on synthetic data next to the conversation, and let the admin
refine it, without touching the installed revision or any record. Model output is untrusted. The
model must see only what the current tenant author may use: the catalog, a self-contained plan
schema, the base revision and synthetic fixtures; never credentials, live records or another
tenant's data.

Two gaps in the existing contracts blocked a useful clarifying question:

1. The Capability Catalog said nothing about roles. A model asked for a page "for the shop leads"
   could not know which roles the host has, which ones a page surface admits, or which roles hold
   an action's permission.
2. The plan checker accepted any role string in a page audience, so a draft could name a role the
   host never assigns, and nobody would ever see the page.

## Decision

**Declared roles in the catalog (descriptive only).** `defineEachformServer({ roles })` declares
the host's roles with a one-line description; a capability may say which declared roles it is for
(`catalog.roles` on a resource, action or page surface). The exported catalog carries
`roles: { <name>: { description } }` and `capability.roles`. A declared role has no members besides
`description` (schema-enforced): it grants nothing, and the host still decides every request. An
undeclared role on a capability is a `catalog.role_undeclared` warning. FieldOps declares
`technician`, `supervisor`, `admin`; `custom.page` is for supervisor and admin; its job reads and
the internal-note action for all three. The catalog digest changes, so every committed plan is
re-pinned.

**Audience check.** `plan.audience.unknown_role` (error) when an audience names a role the catalog
does not declare (only when the catalog declares roles); `plan.audience.excluded` (warning) when it
names a declared role the page surface does not admit.

**Engine in the host, conversation in the control plane.** The authoring engine
(`@eachform/cli/authoring`) runs server-side in the host process, next to the plan checker and
compiler it reuses (both pure). The server SDK's Studio relay exposes three operations
(`authoring/conversations`, `…/{id}`, `…/{id}/turns`) and calls the engine through an injected
`StudioAuthoring` interface; tenant and actor come only from the host session. The control plane
stores conversations (`studio_conversations`, append-only `studio_conversation_turns` and
`studio_conversation_drafts`), scoped to the Studio session's environment and tenant: another
tenant's id is a uniform 404. A conversation is pinned at start to the tenant's installed base
(artifact digest, manifest digest, version) and to the catalog and contract digests; the contract
digest must be the environment's active one. Each turn is saved with compare-and-set on the
conversation version and on the installed base, and bounded: 20 admin requests per conversation,
50 conversations per tenant, 2,000 characters per request, 16 KiB per stored reply, 64 KiB per
draft plan, 96 KiB per request body. The control plane validates every stored draft as a
`feature-plan` document for the conversation's feature, pinned to its catalog and contract, with
the claimed digest. Nothing in these tables is built, signed, installed or published.

**What a model sees (the brief).** A JSON document with a digest: the pins; the self-contained
plan schema (every external `$ref` inlined, 60 definitions, its own digest); the authorable
capabilities only, with relationships to authorable targets only; their schemas; storage access
classes; a `roles` section (declared roles, the page-surface/navigation/resource/action roles,
access-class rule roles, the permissions each capability needs, and the note that these are
declarations and the host decides each request); the base plan (installed revision or the last
valid draft, by digest); and the feature's synthetic fixtures, labelled as such. The prompt is one
generic system prompt with no feature, page, host or demo content (a test enforces that), and
treats brief and conversation text as data.

**Adapter contract.** `AuthoringAdapter.propose(request, signal) → unknown`, one call per attempt.
The engine parses the result strictly: exactly `{kind, message, about, options, planJson, notes}`;
`clarify` (role/value questions need 2–8 `{value, label}` options, role options must be declared
roles), `plan` (the plan as JSON text ≤ 64 KiB) or `unsupported` (explanation, what was asked,
supported alternatives); length bounds, no control/bidi characters. A plan is normalized to the
conversation's pins, must keep the feature id, and must pass `checkPlan`; checker errors are fed
back, at most 2 repairs (3 attempts), then the turn is recorded as `invalid` with the first
diagnostic. A provider failure, refusal or truncation is `invalid` (`unavailable`). In every
invalid or unsupported case the last valid draft stays.

Three adapters, selected by the host's environment, never by guesswork:

| `EACHFORM_AUTHORING_MODEL` | Adapter                                                                                                                                                                                                                                                                                                                                                                    | Needs                                                              |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| unset                      | authoring off (relay operations 404, panel hidden)                                                                                                                                                                                                                                                                                                                         | —                                                                  |
| `scripted`                 | deterministic: a JSON script of `when.includes` phrases → replies (`patch` ops applied to the brief's base plan, or `raw` output for invalid-output tests)                                                                                                                                                                                                                 | `EACHFORM_AUTHORING_SCRIPT`                                        |
| `anthropic`                | Claude via `@anthropic-ai/sdk` 1.16.0 (Messages API, streaming `finalMessage`), default `claude-opus-5-5`, adaptive thinking at `medium` effort, structured outputs (`output_config.format` `json_schema`), prompt caching on system prompt and brief, server-side refusal fallback, 32k max tokens, 120 s, 1 SDK retry                                                    | `ANTHROPIC_API_KEY`; `EACHFORM_AUTHORING_ANTHROPIC_MODEL` optional |
| `openai`                   | OpenAI via `openai` 7.69.0 (Responses API, `responses.create`, `baseURL` pinned to `https://api.openai.com/v1`, no redirects, answer ≤ 1 MiB), default `gpt-6.2-astra` (OpenAI's documented default recommendation on 2026-12-04), `text.format` `json_schema` with `strict: true`, `reasoning.effort` `medium`, `store: false`, 32k max output tokens, 120 s, 1 SDK retry | `OPENAI_API_KEY`; `EACHFORM_AUTHORING_OPENAI_MODEL` optional       |

Keys are checked for presence only; they are read solely to authenticate to their own provider
and never logged or echoed (provider error bodies are not passed on). Both provider schemas are
the same flat envelope (every member required, closed objects, no length keywords), which both
strict modes accept.

**No publish path.** A model-authored draft can only be previewed. The Studio panel has no publish
control for it, the relay has no such operation, and the control plane's publication path accepts
only provider-offered builds (ADR-0020). External tenant authoring stays disabled.

## Alternatives considered

- **Engine in the control plane (Rust).** The plan checker and compiler are TypeScript; a second
  implementation would drift. A sidecar call from management to a TS service adds a new deployed
  component for one slice. Revisit with the generation worker.
- **Conversation state in the host.** The host would need new tables per integration, and
  tenant scoping of drafts would depend on every host getting it right. The control plane already
  scopes Studio sessions per tenant and environment.
- **Tool use / function calling for the plan.** Forced tool choice is not available on the default
  Claude model with adaptive thinking; structured outputs constrain the whole reply instead. The
  plan schema itself is recursive and too large for strict structured outputs, so the plan travels
  as JSON text and is checked by the plan checker.
- **Free-text role guesses.** Rejected: an unknown audience role is now a checker error, and role
  questions may offer only declared roles.

## Consequences

- Hosts that want useful role clarification declare roles; without declared roles, audiences are
  not checked against anything (as before) and the brief says so.
- The model call happens inside the relay request (up to three attempts, 180 s turn budget), and
  the provider credential lives in the host process. The plan (§5.4) puts generation in a worker
  off the request path; that is a follow-up, as are spend limits per tenant, retention and region
  decisions for external providers (new policy needed before real tenants use a provider).
- The demo needed no host code beyond declaring roles, the scripted demo file and the issue
  fixtures. Plans could express everything asked except texting a customer (no such capability).
- `@anthropic-ai/sdk` brings `standardwebhooks` and `@stablelib/*` (incl. Ed25519) transitively;
  they are not used by our protocols (ADR-0010 unaffected). `openai` 7.69.0 has no dependencies
  (its peers are optional and not installed). Both SDKs read their own base-URL variable from the
  environment; the OpenAI adapter pins its base URL, the Claude adapter does not yet (open question).
- Root `mise.toml` task `sdk:build` (used by `refapp:dev`) should also build `packages/cli`, now
  that the reference app imports `@eachform/cli/authoring` (requested, not changed here).

## Verification

- Unit: result contract, brief and schema bundle (Ajv accepts every reference plan; only
  authorable capabilities), loop state machine, scripted adapter, engine on FieldOps, Anthropic
  and OpenAI adapters on fake transports, and one shared adapter contract suite run against all
  three (valid clarification, bounded repair of malformed output, checker feedback then a repaired
  plan, provider failure keeps the last valid draft, only the generic prompt and scoped brief are
  sent). Relay tests in the server SDK; control-plane tests in `apps/management/tests/studio_conversations.rs`.
- End to end: `tests/e2e/src/studio-authoring.e2e.ts` on the managed stack with its own control
  database, driven by the scripted adapter. Results: `docs/phase0/m4-slice1-conversational-drafts.md`.
- Real-model trials: pending for both providers (no credentials configured on the build machine);
  instructions in the slice record.
