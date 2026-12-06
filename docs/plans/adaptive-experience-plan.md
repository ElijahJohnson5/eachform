# Adaptive experience plan

**Status:** Draft for review, not started · **Date:** 2026-12-04 · **Baseline:** `main` at `4d521e8`
(pre-M5 Installation Compliance merged)

**Parent plans:** `docs/eachform-self-service-implementation-plan.md` (M0–M6) and
`docs/plans/Final-implementation-plan-review.md`. This plan does not replace their architecture.
It changes what we build next. The lifecycle machinery is ahead of the product experience, so we
spend the next milestones making the experience match the vision before M5 measures it.

---

## 1. Summary

Eachform's goal is **adaptive software**: a SaaS provider integrates once, and each of its
customers then reshapes the product to fit how they work, without filing a ticket with the
provider's engineers.

The foundation for this is in place and mostly good: tenant-scoped ownership, plans checked
against a capability catalog, declarative pages and collections, composed actions, pure guards on
the authoritative path, exact-artifact publication, signed distribution, revision lineage and
rollback. The experience on top of it is not. The machinery shows through in every surface:

- A tenant admin can only _refine a provider's preshipped plan_. They cannot create something new.
- Every tenant publication waits for a provider engineer, who runs
  `eachform publication approve <id> --digest sha256:… --binding sha256:…`.
- Studio is a stack of developer panels inside the reference app, so no other host can mount it.
- The CLI mirrors the control plane's internal lifecycle, one command per state transition, with
  `--app --env` and digests on almost every call.

This plan has seven experience tracks (E1–E7) and a revised breadth gate (M5′):

| Track | Outcome                                                                                                                                          |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| E1    | **Policy-based auto-publish.** Changes within provider policy go live without a human. The provider controls what counts as within policy        |
| E2    | **`@eachform/studio` package.** A real product shell that the host mounts as a **drawer or a page**, its choice                                  |
| E3    | **Authoring that feels like editing.** Create from blank, edit by plan operations through model tools, stream changes, edit the preview directly |
| E4    | **Preview you believe.** Live read-only data (provider setting) and preview in place on the host's own pages                                     |
| E5    | **A higher ceiling.** Boards, summaries, richer fields, computed values, transitions with history, record automations                            |
| E6    | **Reshape, not just add.** Replaceable regions, host blocks and navigation customization                                                         |
| E7    | **CLI and integration redesign.** A project file, `init`/`dev`/`doctor`/`check`, no copied digests, authoring split out of the CLI               |
| M5′   | **The breadth proof, measured from the tenant's side**                                                                                           |

Principle for all tracks: **keep every guarantee, hide the machinery.** Digests, bindings,
evidence, generations and fences still exist and are still checked. People see them only when
something needs a decision, and in plain language.

---

## 2. Decisions

### Taken (user, 2026-12-04)

| Topic              | Decision                                                                                                                                                                                                                                                                                                                   |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auto-publish       | **Yes.** A tenant change that the provider's publish policy permits is published without a provider human. The provider configures the policy (presets plus rules), and anything outside it goes to a Console review queue                                                                                                 |
| Studio placement   | **The host chooses** between a drawer over the app and a dedicated page. Both are first-class modes of one package                                                                                                                                                                                                         |
| Plan               | This document, detailed, before implementation. No phase agents launch until an explicit "start" (standing rule)                                                                                                                                                                                                           |
| Live-data preview  | **`live-read-only` is the default** provider setting (`preview.data`). The host resolves reads under the admin's own authority, and the model and control plane never receive the data. A provider can switch to `synthetic`                                                                                               |
| Local stack images | **Yes.** Build pinned images of management and the build worker so `eachform dev --local` can run the full stack. `eachform dev` still connects to a linked development environment by default                                                                                                                             |
| E6 timing          | **Run the region experiment before M5′** and productize regions after it. M5′ includes the experiment's job-details reshape as a recorded case                                                                                                                                                                             |
| Templates          | **Install, then refine; no forks in v1.** "Use this template" publishes the provider's offered feature for the tenant through the publish policy, and the tenant changes it on today's refine path (same identity, data persists). "Duplicate as my own" is deferred until a tenant needs two independent copies. See §8.1 |
| Actions in policy  | **A per-action switch, no effect taxonomy.** The Console lists each authorable action with "Tenants can use without review", off by default; a newly registered action starts off. See §6.3                                                                                                                                |

### Proposed defaults (review before the relevant track starts)

| Topic                          | Proposed default                                                                                                                                                                                                  | Track |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| Guards and auto-publish        | **Never auto-published in this plan.** Guard changes keep provider evidence and review (ADR-0026) and the coordinated rollout (ADR-0021). Revisit after M5′                                                       | E1    |
| First publish of a new feature | The policy rule decides. The "Recommended" preset auto-publishes a new tenant-owned feature that uses only presentation, own data and actions the provider marked "no review"                                     | E1    |
| Studio styling                 | Studio chrome ships one stylesheet with `ef-`-prefixed classes and CSS custom properties, so it doesn't depend on the host's Tailwind. Feature content renders through the host's component map, as it does today | E2    |
| Model interface                | Tool use with typed plan operations replaces "return the whole plan as a JSON string". The current single-shot path remains a fallback adapter mode                                                               | E3    |

---

## 3. Where we are (audited at `4d521e8`)

### 3.1 Studio

| Observation                                                                                                                                                                                                   | Where                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Studio UI lives in the reference app, about 2,000 lines over 15 files. Another host would have to rebuild it                                                                                                  | `apps/reference-field-service/app/(app)/studio/*`, `src/ui/studio-*`    |
| The page renders three or four stacked cards: "Workspace connection" (reports whether a contract digest is active), "Sample feature draft" (an M1 test button), "Change a feature with Studio" and publishing | `studio-workspace.tsx`                                                  |
| Authoring starts from a **dropdown of provider features**. The plans and preview fixtures the engine may use are imported by hand into the host                                                               | `src/server/studio-authoring.ts` (`PLANS`, `FIXTURES`)                  |
| Every conversation is pinned to an installed base. There is no way to start without one                                                                                                                       | ADR-0023, ADR-0025; `actions/studio_conversations.rs`, `studio_base.rs` |
| The model returns one JSON object with `planJson`, the complete plan as a string, on every turn. No tools, no streaming, repair by resubmission                                                               | `packages/cli/src/authoring/prompt.ts`, `engine.ts`                     |
| The admin sees "N requests left in this conversation" (20 per conversation)                                                                                                                                   | `studio-authoring.tsx`, ADR-0023 bounds                                 |
| Preview renders only pinned synthetic fixtures                                                                                                                                                                | ADR-0020 §2; `actions/previews.rs`; `createPreviewPageClient`           |
| Technical states reach the user: base lineage text, stale codes, binding staleness                                                                                                                            | `studio-publishing.tsx`, `studio-review-text.ts`                        |

### 3.2 Publication

| Observation                                                                                                                                                                                  | Where                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Every tenant request needs a provider publisher with `Approve` and `Install`, quoting the artifact digest and the binding digest                                                             | ADR-0020 §4; `actions/publication_requests.rs`                        |
| The Console shows only a count ("N change(s) awaiting publication"). Approval happens through the CLI or API                                                                                 | `resources/js/pages/installations/Index.tsx`                          |
| Strong building blocks already exist: the canonical binding with stale detection, structured review facts derived from the artifact, and truthful status (approved is never shown as active) | `publication_binding.rs`, `studio_review.rs`, `publication_status.rs` |
| No publish policy evaluator exists. `installation_rules.rs` checks names and compatibility, not who may publish what                                                                         | `actions/installation_rules.rs`                                       |

### 3.3 Expressiveness

`protocol/schemas/feature-plan.schema.json` supports collections with JSON Schema records, pages
on `custom.page`, `list`, `detail`, `create` and `edit` views, `text` and `badge` display, links,
action steps with bindings, and guard rules with conditions (`all`, `any`, `field`, `count`,
`present`). That covers CRUD over a collection plus deny rules. Everything a customer builds looks
like a list with a form.

### 3.4 CLI and integration

| Observation                                                                                                                                                                                                                         | Where                                                                  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| About 25 commands follow the internal lifecycle: `contracts push/activate`, `feature push`, `build start/status`, `release approve`, `install`, `studio offer`, `publication …`, `suite …`, `evidence show`, `guard-rollout report` | `packages/cli/src/usage.ts`                                            |
| `--app` and `--env` appear on nearly every command. Digests are passed by hand between commands                                                                                                                                     | same                                                                   |
| `guard-rollout report` asks a human to report state the host SDK already holds                                                                                                                                                      | ADR-0021, `actions/guard_rollouts.rs`                                  |
| There is no `init`, `link` or `doctor`. `dev` needs a kit, then `trust`, then `up`, plus a separate `pin`                                                                                                                           | `dev*.ts`, `devkit*.ts`                                                |
| Three project files: `eachform.dev.json`, `eachform.local.json`, the contract and catalog exports                                                                                                                                   | reference app `eachform/`                                              |
| The authoring engine and plan compiler ship inside the CLI. The host server imports `@eachform/cli/authoring`                                                                                                                       | `packages/cli/src/authoring`, `plan/`; reference `studio-authoring.ts` |
| The host mounts five Eachform routes (`slots`, `submit`, `pages`, `page-submit`, `studio/[...operation]`)                                                                                                                           | `apps/reference-field-service/app/api/eachform/*`                      |
| The quickstart starts with the runtime sidecar                                                                                                                                                                                      | `docs/quickstart.md`                                                   |

---

## 4. Target experience

### 4.1 Tenant admin

> Dana, an operations admin at a FieldOps customer, opens a job and clicks **Customize** in the
> header. A drawer opens. She types "We need to track the equipment we bring to each job and see
> everything that needs repair." In a few seconds the drawer streams "Added an Equipment page for
> each job · Added an 'Equipment needing attention' page for supervisors and admins". Behind the
> drawer, the app shows the draft Equipment page for the job she was on, with her real job's
> data, marked "Previewing draft". She clicks the "Serial" column header, renames it "Serial /
> asset tag" and drags it first. She asks for the attention page to show only broken equipment.
> Studio asks one question ("Should equipment marked _needs attention_ appear there too, or only
> _out of service_?") with two buttons. She clicks **Publish**. The status reads "Live for your
> team" about ten seconds later. Nobody at FieldOps was involved, because every fact of the change
> is permitted by FieldOps's policy (the worked example in §6.3).

| Step                   | Today                                                    | Target                                                                        |
| ---------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Entry                  | Go to `/studio`, pick a provider feature from a dropdown | **Customize** from any page (drawer) or a Studio page; "Create something"     |
| Starting point         | Must refine an installed provider plan                   | Blank, a provider template, or an installed feature                           |
| Feedback while working | Spinner, then a whole new draft                          | Streaming changelog. Preview updates as each operation applies                |
| Small edits            | Another model turn                                       | Click and edit in the preview, instantly, without a model call                |
| Preview data           | Synthetic fixtures                                       | Her own data, read-only, if the provider allows it                            |
| Publish                | Request, then wait for a provider engineer with the CLI  | Live within policy. Outside it, "Waiting for FieldOps review" with the reason |
| Undo                   | Restore an earlier revision                              | Same, plus per-operation undo while drafting                                  |

### 4.2 Provider engineer (integrator)

```sh
npx eachform init          # detects Next.js, shows the files it would write, applies on confirm
# fill in one function: resolve the signed-in user's tenant and role
npx eachform dev           # runtime + linked dev environment; opens the app with Studio
npx eachform doctor        # every wiring check, one fix per failure
```

The host has one route file (`app/api/eachform/[...eachform]/route.ts`), one server module and
either `<EachformStudio mode="page" />` or `<EachformStudioDrawer />` mounted in its layout.

### 4.3 Provider operator

The Console is the operator's home. A **Publish policy** page sets what tenants may ship alone. A
**Review queue** shows the requests the policy routed to a human, in plain language with an
approve button. An **Activity feed** lists what tenants shipped automatically and under which
rule. The CLI covers the same operations for scripts and CI, and nobody has to copy a digest.

---

## 5. Principles

1. **Policy decides when a human is needed.** Humans review exceptions, not every change.
2. **One model of change.** Chat, direct manipulation, templates and repairs all produce the same
   typed plan operations, checked by the same checker.
3. **Stable identity is structural.** Operations address IDs, never positions or labels, so a
   rename never recreates a collection.
4. **Hide digests, don't drop them.** The UI and CLI carry bindings for the user, and every check
   stays server-side.
5. **The model never sees customer data and never holds authority.** Live preview data flows
   host → browser only. Publishing is a deterministic policy decision.
6. **Every new primitive ships end to end:** schema, checker, lowering, renderer, catalog entry,
   plan operations, changelog text, model docs, eval prompts and policy class (§13 checklist).
7. **Plain language everywhere a tenant looks.** A "Technical details" disclosure is available
   for provider staff.

---

## 6. E1: Publish policy and auto-publish

### 6.1 Concepts

- **Publish policy:** per environment, immutable revisions with a current pointer, as the
  self-service plan already sketched for `tenant_authoring_policy_revisions`. A policy revision
  has a digest and an author, and every change to it is audited.
- **Change facts:** a canonical document derived **server-side from the built artifact** and the
  tenant's current installed revision, never from the plan's or the model's claims. Extend
  `studio_review.rs`, which already derives structured facts, into a stable, versioned
  `change-facts` schema in `protocol/schemas/`.
- **Decision:** `permit | review | deny`, plus the matching rule IDs, the policy revision digest
  and the change-facts digest. It is stored in `publication_decisions`, a new append-only table.

### 6.2 Change facts vocabulary (v1)

| Fact class                  | Examples                                                                                                                                      |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `feature.added`             | The first publish of a new tenant-owned feature                                                                                               |
| `presentation`              | Labels, titles, field order, visibility of existing fields, display kind, view filters and sort over the feature's own data, navigation order |
| `page.added/removed`        | A new `custom.page` (with its navigation entry, if any), a removed page                                                                       |
| `audience.initial`          | The roles of a page or operation that didn't exist before (every page of a new feature). Carries `withinSurface`                              |
| `audience.widened/narrowed` | Roles added to or removed from an existing page or operation. Carries `withinSurface`                                                         |
| `collection.added`          | A new feature-owned collection, with its access class                                                                                         |
| `schema.additive`           | A new optional field, a new enum member                                                                                                       |
| `schema.retained`           | (Restore only) The target schema lacks a field current records have, and storage keeps it untouched. See §6.5                                 |
| `schema.breaking`           | A removed field, a narrowed type, a new required field without a default. **Always deny** in v1 (unsupported evolution)                       |
| `records.operations`        | Operations granted on a collection (`create`, `update`, `transition`)                                                                         |
| `resource.read`             | A newly used host resource, by ID (only catalog-authorable resources can appear; the checker refuses the rest)                                |
| `action.use`                | A newly used host action, by ID                                                                                                               |
| `automation.added`          | (E5) An automation and the actions it calls                                                                                                   |
| `region.replace`            | (E6) Replaces a provider region                                                                                                               |
| `guard.*`                   | Any guard added or changed. **Always review** in this plan                                                                                    |
| `limits`                    | Counts of pages, collections and automations after the change, against the policy's caps; `limits.exceeded` when any cap is passed            |
| `unclassified`              | Any artifact difference the deriver doesn't recognize. Never permitted                                                                        |

`withinSurface` is true when every role is one the catalog says the page surface (or the
operation) admits (`roles.pageSurfaces` and `capability.roles`, ADR-0023). A role outside that set
isn't refused by the checker (it's the `plan.audience.excluded` warning), so the policy decides it.

### 6.3 Policy rules

For each fact, the first rule that matches decides its outcome, so narrower rules come before
broader ones. A fact no rule matches takes the policy's `default`. The decision is the strictest
outcome across all facts (`deny` > `review` > `permit`). Floors and caps are applied after the
rules and can only make the outcome stricter.

The "Recommended" preset:

```jsonc
// eachform policy file (also editable in the Console)
{
  "policyVersion": 1,
  "preset": "recommended",
  "tenants": { "autoPublish": "all" }, // or { "only": [...] } / { "except": [...] }
  "publishers": "host-decides", // host's canPublish(actor) gates the button
  "rules": [
    // Narrow first: anyone outside the roles the surface is meant for goes to review.
    {
      "id": "audience-outside-surface",
      "when": { "fact": ["audience.initial", "audience.widened"], "withinSurface": false },
      "then": "review",
    },
    {
      "id": "new-features-and-pages",
      "when": { "fact": ["feature.added", "page.added", "page.removed"] },
      "then": "permit",
    },
    {
      "id": "audience-within-surface",
      "when": { "fact": ["audience.initial", "audience.widened", "audience.narrowed"] },
      "then": "permit",
    },
    { "id": "presentation", "when": { "fact": "presentation" }, "then": "permit" },
    {
      "id": "own-data",
      "when": {
        "fact": ["collection.added", "schema.additive", "schema.retained", "records.operations"],
      },
      "then": "permit",
    },
    { "id": "authorable-reads", "when": { "fact": "resource.read" }, "then": "permit" },
    {
      "id": "no-review-actions",
      "when": { "fact": "action.use", "action": ["jobs.addInternalNote"] },
      "then": "permit",
    },
    // Every other action.use, automation.added and unclassified fact takes the default.
  ],
  "default": "review",
  "limits": { "pagesPerTenant": 30, "collectionsPerTenant": 20, "autoPublishesPerHour": 20 },
  "floors": {
    "guard": "review",
    "region.replace": "review",
    "unclassified": "review",
    "schema.breaking": "deny",
    "limits.exceeded": "deny",
  },
}
```

`authorable-reads` permits any resource the catalog exposes to Studio, because exposing it was
already the provider's decision. The host still authorizes every read for the actual member at use
time.

#### Worked example: Dana's blank Equipment feature

The plan is the reference `equipment-management` plan built from blank: one job-anchored
collection and four `custom.page` pages for supervisors and admins, two of them in navigation.

| Fact                                                                                       | Matching rule             | Outcome                             |
| ------------------------------------------------------------------------------------------ | ------------------------- | ----------------------------------- |
| `feature.added` equipment-management                                                       | `new-features-and-pages`  | permit                              |
| `page.added` × 4 (equipment, job-equipment, equipment-edit, equipment-attention)           | `new-features-and-pages`  | permit                              |
| `audience.initial` supervisor, admin on each page (`withinSurface: true`)                  | `audience-within-surface` | permit                              |
| `presentation` (navigation entries "Equipment" at 20, "Equipment needing attention" at 21) | `presentation`            | permit                              |
| `collection.added` equipment (access class `job-anchored`)                                 | `own-data`                | permit                              |
| `records.operations` equipment: list, create, update                                       | `own-data`                | permit                              |
| `resource.read` jobs.list                                                                  | `authorable-reads`        | permit                              |
| `limits` 4 of 30 pages, 1 of 20 collections, first publish this hour                       | (within caps)             | permit                              |
| **Decision**                                                                               |                           | **permit: published automatically** |

The same feature, changed:

| Change                                                        | New fact                                                                                          | Outcome                                   |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| Rename "Serial" to "Serial / asset tag", move it first        | `presentation`                                                                                    | permit                                    |
| Add an optional "Purchase date" field                         | `schema.additive`                                                                                 | permit                                    |
| Log an internal note on the job when equipment is added       | `action.use` jobs.addInternalNote                                                                 | permit (switch on in the policy)          |
| Record an inspection from the equipment page                  | `action.use` jobs.recordInspection                                                                | **review** (default)                      |
| Let technicians open the Equipment page                       | `audience.widened` technician (`withinSurface: false`, `custom.page` admits supervisor and admin) | **review**                                |
| Make "Serial" required on an existing collection with records | `schema.breaking`                                                                                 | **deny**, with "make it optional" offered |

M5′ and the E1 e2e tests assert these tables exactly.

- **Presets.** "Review everything" (today's behavior), "Recommended" (shown above), and "Open"
  (everything except the floors). The Console shows a preset as a rule table that the provider can
  edit.
- **Floors** cannot be loosened in this plan: guards always need review, breaking schema changes
  are always denied.
- **Actions: a per-action switch (user, 2026-12-04).** The Console lists every authorable
  action from the catalog with its description and one switch, "Tenants can use without review",
  off by default. Turning it on adds the action ID to the `no-review-actions` rule. A newly
  registered action starts off, so the policy fails closed without the provider doing anything.
  We considered an effect taxonomy on each action (`internal | external | financial`) and set it
  aside: it adds a concept to the SDK, and providers would still have to judge each action. If
  the list grows long, a grouping can be added later as a convenience over the same switches.
- **Unmatched facts** take the policy's `default`, which is `review` in every preset.
- **Publisher eligibility** stays with the host. The Studio relay's `resolveAuthor` returns
  `canPublish` along with the author context. A tenant member who may draft but not publish sees
  "Ask an admin to publish".
- **Simulation.** The Console's policy editor shows, "Under this draft policy, the last 50
  requests would have been: 41 permitted, 7 review, 2 denied". This is computed from stored
  change facts.

### 6.4 Flow

1. The tenant clicks **Publish**. The relay sends the request with the binding, as today (the UI
   carries the digest; the user never sees it).
2. The control plane locks the environment, re-derives the binding (existing), derives the change
   facts, evaluates the current policy revision and writes the decision.
3. **Permit:** in the same transaction, a system actor `policy:<revision-digest>` performs exactly
   what `publication approve` does: sign if needed, install, enqueue the snapshot. Audited with the
   rule IDs.
4. **Review:** the request enters the review queue with the facts and the matching rules. Studio
   shows "Waiting for FieldOps review: uses _Record inspection_".
5. **Deny:** Studio shows the reason and a supported alternative when the facts allow one ("Remove
   the required field, or make it optional"). Nothing is queued.
6. Status keeps today's truthfulness: **Live** only after runtime acknowledgment of the bound
   artifact (`publication_status.rs`).

### 6.5 Safety properties (tested)

- Change facts come only from the artifact and the installed state. A plan or model claim never
  enters the evaluator.
- A policy change between the request and the decision causes a re-evaluation under the lock,
  never a decision under a stale revision.
- A tightened policy doesn't remove existing installs. The Console lists the tenants whose current
  revisions would no longer pass, and the provider can suspend them with the existing path.
- **Rollback has no exception.** Restoring an earlier revision publishes that artifact again as a
  new revision and generation, under every current check: binding, active contract compatibility,
  storage compatibility with today's records, grants intersected with current policy
  (`installations::rollback` already intersects), caps, and the current policy over the change
  facts from the installed revision to the target. A prior approval is shown as evidence ("approved
  by policy on 3 Dec") and recorded on the decision. It never replaces a check.
- **Restoring across a schema change.** Going back to a revision whose schema lacks a field that
  current records have is `schema.breaking` (deny), unless storage keeps fields the older schema
  doesn't know when the older form updates a record. In that case the fact is `schema.retained`
  ("records keep _Purchase date_; the restored version won't show it"), which the Recommended
  preset permits. E1-a confirms what storage does today (self-service plan §5.3 calls this out) and
  derives the fact from that behavior, not from an assumption. Studio says plainly when a restore
  isn't possible and why.
- Rate limits and caps apply before signing.
- Automatic decisions never touch guards (floor). There's no path by which a permit installs a
  guard-bearing artifact.
- The kill switch is unchanged: provider suspension of a tenant's Studio publishing, a feature, or
  the host-local kill switch.

### 6.6 Console

The Console is the provider's half of the product and is as important as Studio (user,
2026-12-04: "the biggest thing to get right now"). Two work packages own it: **E1-c1** (the
experience foundation, which needs no policy) and **E1-c2** (policy, review and activity screens on
top of E1-b). E1-c1 starts from the walkthrough findings in
`docs/plans/eachform-workflow-and-ui-platform.md`: Studio requests have no inbox, Features has no
direct navigation entry, and live, requested and deploying state are spread over three pages.

**E1-c1, experience foundation:**

- **Navigation by job to be done:** Overview, Reviews (with a count), Features, Tenants and
  installs, Activity, Contracts, Settings (environments, credentials, members). A provider never
  needs a digest to find something.
- **Overview, "Needs your attention":** pending reviews, blocked or failed rollouts, failed builds,
  runtimes behind the desired generation. Below that, recent tenant activity.
- **Reviews inbox and request page** on today's API: tenant, feature, plain-language change list
  (`studio_review.rs`), the preview package rendered with the existing preview surface, guard
  evidence state, Approve and Refuse. The page submits the binding and artifact digest it
  displayed. A stale request explains what changed and reloads.
- **Feature page:** per tenant and environment, **Live**, **Requested** and **Deploying**, linking
  to the request and the revision history.
- **Technical details** (digests, generations, bindings) behind a disclosure on every page.
- Empty, loading and error states for every screen, keyboard and screen-reader checks, light and
  dark, narrow widths.

**E1-c2, policy screens:**

Carried over from the E1-c1 review (2026-12-05): restyle **Tenants & installs** and the cross-org
**Dashboard** in the new language (update the phase 3 e2e text assertions with them), cap the
Overview's activity list (about six items, then "All activity"), and add a "publication pending"
attention item for approved requests no runtime has picked up yet.

- **Publish policy:** preset picker, rule table, floors (read-only), limits, tenant scope,
  simulation, revision history with diff.
- **Review queue:** a card per request: tenant, feature, plain-language change list (from the
  facts), matching rules, preview link (the offer preview package), evidence state for guards
  (ADR-0026). Approve and Refuse buttons send the binding digest the page loaded. A stale binding
  shows "This request changed since you opened it" and reloads.
- **Activity:** an auto-published and reviewed feed with filters by tenant, rule and feature.
  Clicking a row shows the revision diff and offers rollback or suspend.

### 6.7 CLI

`eachform policy show | set <file> | simulate <file>`, and `eachform reviews` (list, approve,
refuse) resolving digests from the request. `publication approve` remains as a deprecated alias.

### 6.8 Exit evidence

- Management tests for every outcome and every floor, stale policy under concurrent publish,
  idempotent retries, caps, rate limits and audit rows.
- Managed e2e: a presentation change goes live with zero provider actions; a `jobs.recordInspection`
  change waits in the queue and is approved from the Console UI; a breaking schema change is
  denied with a reason; a guard change still requires evidence and review.
- ADR-0027 _Publish policy and auto-publish_.

**Effort:** 6–9 engineer-days.

---

## 7. E2: `@eachform/studio` package and shell

### 7.1 Package

New `packages/studio` (`@eachform/studio`, React, browser-only):

```tsx
// Page mode: the host owns the route and layout
import { EachformStudio } from '@eachform/studio';
<EachformStudio endpoint="/api/eachform" />

// Drawer mode: mounted once in the authenticated layout
import { EachformStudioDrawer, StudioLauncher, useStudio } from '@eachform/studio';
<EachformStudioDrawer endpoint="/api/eachform" />
<StudioLauncher />                     // a "Customize" button; or call useStudio().open(...)
useStudio().open({ surface: 'job.details.sidebar', context: { jobId } });
```

- Both modes share one app (`StudioApp`) with three routes, kept in internal state so the host's
  router isn't touched: **Home**, **Editor** and **History**.
- The host chooses with configuration only. A host may mount both (a launcher in pages, and a full
  page in settings).
- The server side stays in `@eachform/server/studio` (relay, session, CSRF, origin checks). It is
  reached through the single route handler from E7.
- `resolveAuthor` returns `{ context, canPublish }`. The SDK sends `canPublish` to Studio for the
  button state and re-checks it on the publish relay call.

### 7.2 Information architecture

| Screen      | Content                                                                                                                                                                    |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Home**    | A prompt box: "What do you want to build?" Below it, **Your customizations** (cards: name, status, last change, who) and **Templates from FieldOps** (offers)              |
| **Editor**  | Two panes: conversation with a changelog on the left, preview on the right (in drawer mode, tabs: Chat · Preview · Changes). Top bar: name, status pill, Undo, **Publish** |
| **History** | Revisions with who, when and a plain-language diff; Restore; "What stays": data is kept                                                                                    |

### 7.3 One status model

The server derives the status from `publication_status.rs`, and Studio maps it to copy:

| Status      | Copy                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------- |
| `draft`     | "Draft: your team doesn’t see it until you publish"                                         |
| `checking`  | "Checking…"                                                                                 |
| `ready`     | "Ready to publish" (or "Ask an admin to publish")                                           |
| `review`    | "Waiting for FieldOps review", with the reason                                              |
| `deploying` | "Publishing…"                                                                               |
| `live`      | "Live for your team"                                                                        |
| `blocked`   | One sentence and one action ("FieldOps paused publishing. Your live version is unchanged.") |
| `denied`    | The reason and a supported alternative                                                      |

Digests, generations, bindings and lineage appear only under **Technical details**, which shows
only when the host passes `showTechnicalDetails` (provider staff).

### 7.4 Remove from the tenant UI

- The "Workspace connection" card. A connection problem becomes a single full-screen state with
  Retry.
- The "Sample feature draft" button. The M1 API and its e2e test remain.
- The visible turn counter. Bounds stay server-side; Studio shows a notice only at three or fewer
  remaining turns, with "Continue from this draft in a new conversation".

### 7.5 Styling and accessibility

- **Default components need a real design** (E1-c1 review, 2026-12-05). The Console's review
  preview and Studio both render feature pages through `@eachform/react`'s `defaultComponents`,
  which today look raw: bulleted lists, underlined links, enum values shown as `in_progress`. E2
  redesigns the defaults (list/table, key-value, badge with humanized enum labels, links as
  buttons or row actions, forms, empty states) with the frontend-design skill, so a host with no
  component map still looks finished. This is the plan's §2.7 requirement from the final review.

- `@eachform/studio/styles.css`: `ef-` classes and tokens (`--ef-color-accent`,
  `--ef-radius`, `--ef-font`), light and dark. The host can override tokens or pass `theme`.
- Feature previews render through the same `EachformProvider` component map as production, so the
  preview matches the published look.
- The drawer traps focus, closes on Escape, labels its regions, can be resized and remembers its
  width. It meets the existing a11y test bar (`forms-a11y.test.tsx` conventions).

### 7.6 Reference app

Replace `app/(app)/studio/*` with about 20 lines: a `Customize` launcher in the job header, the
drawer in the layout, and a settings page in page mode. That proves both modes.

### 7.7 Exit evidence

Package tests (rendering, status mapping, both modes, keyboard), reference e2e in both modes,
an install of the packed tarball into a scratch Next app outside the workspace, and ADR-0028
_Studio package and placement_.

**Effort:** 5–8 engineer-days. The move is mechanical; the shell and states are the real work.

---

## 8. E3: Authoring that feels like editing

### 8.1 Create from blank and from templates

- **New tenant-owned feature.** `POST authoring/conversations {start: "blank"}` allocates a feature
  with `owner_tenant_id` set (the column exists since M1) and an immutable, collision-resistant
  slug in the tenant namespace. The display name stays editable. The conversation's base is
  `none`.
- **Lineage without a base.** Generalize ADR-0024/0025: a candidate for a tenant-owned feature with
  no prior installation is valid. The first publish creates the installation. Later conversations
  use the existing Studio-published-base lineage. Database triggers keep the tenant scoping already
  enforced for scoped artifacts.
- **Templates: install, then refine (user, 2026-12-04).** Studio Home lists the provider's offers as templates.
  "Use this template" publishes the offered revision for the tenant through the publish policy,
  which is the existing offer → publication path, now decided by E1. The tenant then changes it on
  today's refine path. The feature keeps the provider's identity, so records persist through every
  later refinement and rollback, and no new lineage code is needed.

  | Option                               | For                                                                                                           | Against                                                                               |
  | ------------------------------------ | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
  | **Install, then refine** (proposed)  | Already built (ADR-0020, -0024, -0025); one copy per tenant; the provider can see which template it came from | One copy per template per tenant; a second, independent variant isn't possible        |
  | Fork into a new tenant-owned feature | Any number of variants; the tenant fully owns it                                                              | New lineage code; data doesn't carry over; the provider loses sight of the connection |

  Either way, a tenant's refinement doesn't automatically receive the provider's later changes to
  the template. Merging provider updates into tenant refinements is a roadmap item (self-service
  plan, "Existing feature customization"). "Duplicate as my own" (fork) is deferred until a tenant
  asks for two independent copies.

- **The engine no longer hardcodes plans.** The host engine receives provider plans through the
  catalog and offer packages that the control plane already stores. The reference app's
  hand-imported `PLANS`/`FIXTURES` list goes away.

### 8.2 Plan operations (`PlanOp`)

A typed, versioned operation set over `FeaturePlanV1`. Operations address stable IDs.

| Group       | Operations                                                                                                                     |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Feature     | `setFeatureInfo`                                                                                                               |
| Collections | `addCollection`, `addField`, `setFieldLabel`, `setFieldRequired` (only additive-safe directions), `addEnumValue`, `setIndexes` |
| Pages       | `addPage`, `removePage`, `setPageTitle`, `setAudience`, `setNavigation`                                                        |
| Views       | `addView`, `removeView`, `setViewFields` (order, visibility, display), `setViewFilter`, `addLink`, `removeLink`                |
| Actions     | `addActionStep`, `bindStepInput`, `removeActionStep`                                                                           |
| Later       | E5 and E6 operations (`addBoard`, `addSummary`, `addComputedField`, `addTransition`, `addAutomation`, `replaceRegion`)         |
| Escape      | `replacePlan` (whole plan, for the fallback adapter and repairs)                                                               |

- `applyOps(plan, ops) → { plan, problems, changelog }` is pure and lives in the new authoring
  package (E7). It runs `checkPlan` after each batch. A batch with errors is rejected as a unit,
  and its problems go back to the model.
- **Changelog** lines are generated deterministically from the operations (never from model text):
  "Added field _Serial / asset tag_ (required text) to Equipment". They are the basis of both the
  stream and History.
- **Undo** reverts an operation batch. The draft history is the list of applied batches.

### 8.3 Model interface

Replace "return one JSON with `planJson`" with a bounded tool loop per admin turn:

| Tool                                     | Purpose                                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| `catalog_search(query)`                  | Find resources, actions, surfaces and roles (scoped catalog only)             |
| `catalog_describe(id)`                   | Schema, roles and description of one capability                               |
| `plan_read(path?)`                       | The current draft (or part of it)                                             |
| `plan_apply(ops[], reason)`              | Apply operations. Returns problems or the changelog plus a short plan summary |
| `ask(question, options[], about)`        | End the turn with one focused question (same rules as today's `clarify`)      |
| `finish(summary, notes[])`               | End the turn                                                                  |
| `unsupported(missing[], alternatives[])` | End the turn without changes (same rules as today)                            |

- Limits: 12 tool calls and the existing token and spend caps per turn. Repairs happen inside the
  loop, so a turn no longer burns attempts on full-plan resubmission.
- The system prompt stays generic (no feature names, no demo content), as ADR-0023 requires. It
  moves its schema-heavy content into tool results, which shrinks the brief.
- Adapters: extend `anthropic-adapter.ts` and `openai-adapter.ts` with tool use. Keep
  `scripted-adapter.ts` for CI, scripting tool calls. The single-shot path remains as the
  `mode: "single-shot"` fallback.

### 8.4 Streaming and draft recovery

**Saved and provisional.** The _saved draft_ is the conversation's latest committed version in
the control plane (ADR-0023 compare-and-set). Operations streamed during a running turn are
_provisional_. They show in the preview and the changelog in a distinct "Studio is working…"
style, they belong to no saved version, and nothing can build or publish them.

**A turn's life.**

1. The browser creates a `turnId` (random, 128-bit) and posts the message with the
   `expectedVersion` it shows. The relay registers the turn in the control plane as `running` with
   a lease (2 minutes, renewed while the stream is alive), then streams server-sent events:
   `status`, `ops` (changelog lines and the provisional draft digest), and finally `saved`,
   `question`, `unsupported` or `error`.
2. When the model finishes, the host engine commits the whole turn at once: `turnId`, the
   resulting plan and its digest, the operation batches and `expectedVersion`. The control plane
   stores it with compare-and-set. **`turnId` is the idempotency key**: committing the same
   `turnId` again returns the stored result, so a retried commit never creates a second turn.
3. `saved` carries the new version. The browser turns the provisional lines into saved ones.

**If the base moved during the turn** (another tab or another admin saved first), compare-and-set
fails. The engine re-applies the turn's operation batches to the new saved draft once: operations
address stable IDs, so this is deterministic. If the result passes the checker, it commits that,
and the changelog says "Applied on top of changes made in another window". Otherwise the turn ends
with "Your draft changed while Studio was working", provisional lines are removed, and the request
text stays in the input box.

**If the connection drops**, the browser asks `GET authoring/conversations/{id}/turns/{turnId}`:

| Answer                                                            | Studio does                                                                                                                                                                 |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `saved`                                                           | Shows the saved result. Nothing is applied twice                                                                                                                            |
| `running`                                                         | Reattaches to the stream if the host still has it, otherwise polls until the turn ends                                                                                      |
| `failed`, or `running` with an expired lease (the host restarted) | Removes the provisional lines, reverts the preview to the saved draft, says "Studio's last change wasn't saved", and offers Retry with the same text and a **new** `turnId` |
| not found                                                         | The request never reached the control plane: the same handling as `failed`                                                                                                  |

The browser keeps `turnId` and the request text in `sessionStorage` until the turn resolves, so a
reload recovers the same way.

**While a turn runs:**

- **Publish** is disabled in the UI. The server refuses it anyway: a publication names a saved
  draft version (ADR-0024), and provisional operations have none. If a turn saves after a build
  was requested for an older version, the existing `stale_draft` rule applies to that request.
- **Direct edits** are paused. Edit mode is read-only with a **Stop** button. Stop cancels the
  turn, discards its provisional operations and leaves the saved draft unchanged. Queuing edits
  behind a model turn is deferred until we see whether pausing bothers people.
- **Undo** is disabled until the turn resolves.

### 8.5 Direct manipulation

- The preview has an **Edit mode**. Clicking a label renames it inline. Dragging reorders fields.
  An eye icon hides a field. "+ Field" opens a small typed form (name, type, required). "Who can
  see this?" opens a role picker for declared roles.
- Every gesture produces a `PlanOp` batch posted to `authoring/conversations/{id}/ops` (a new relay
  operation) with its own `turnId` and `expectedVersion`. It's saved as a turn of kind `edit`.
  **No model call.** Same checker, same changelog, same undo.
- The edit shows at once as provisional and becomes saved on the response, usually well under a
  second. If compare-and-set fails, the client re-applies the batch to the latest saved draft (the
  same stable-ID rebase as a model turn) and retries once. A batch that no longer applies (the
  field it renamed was removed elsewhere) is reverted with a notice naming the edit. Lost
  connections use the same `turnId` lookup as model turns.
- **Undo** posts the inverse batch as a new saved turn. It never edits history locally, so undo
  survives reloads and reaches other tabs.
- The conversation shows edits inline ("You renamed Serial → Serial / asset tag"), so the model
  sees them as context on the next turn.

### 8.6 Capability requests

When a turn ends `unsupported`, Studio offers **Ask FieldOps for this**. That creates a capability
request (tenant, redacted request text, missing capability class) in a Console inbox. The provider
sees aggregated demand ("9 tenants asked for SMS on job close"), which is the feedback loop that
grows the catalog.

### 8.7 Authoring evals

- `packages/authoring/evals/`: about 60 synthetic requests over the reference catalog (create,
  refine, clarify, unsupported, adversarial), each with held-out assertions on the resulting plan
  (not on wording).
- CI runs them with the scripted adapter (deterministic). A nightly or manual job runs a pinned
  real model and records success rate, tool calls, latency and cost to `docs/` evidence. M5′ uses
  the same harness.

### 8.8 Exit evidence

Unit tests for every operation (apply, invert, checker interaction, stable IDs under renames),
engine tests with scripted tool loops, a streaming relay test, recovery tests (a commit retried
with the same `turnId` saves once; a connection dropped after commit shows the saved result; a host
killed mid-turn expires the lease and reverts the preview; a concurrent save rebases or refuses;
publish refused during a turn; Stop discards provisional operations), an e2e that creates from blank,
edits in the preview and publishes, eval baseline numbers recorded, and ADR-0029 _Plan operations
and tool-based authoring_.

**Effort:** 9–13 engineer-days.

---

## 9. E4: Preview you believe

### 9.1 Live read-only data (the default provider setting)

- `preview.data: live-read-only | synthetic` in the publish policy document (§6.3), per
  environment. **`live-read-only` is the default** (user, 2026-12-04). A provider can switch an
  environment to `synthetic`, for example where its compliance rules forbid showing real records
  in a draft.
- In `live-read-only`, the Studio preview uses a new `createLivePreviewPageClient`:
  - **Host resource reads** go through the relay (`preview/resolve`) to the host's own resource
    `authorize` and `resolve`, **as the admin**. Only resources that the draft plan requires and the
    catalog marks authorable are allowed. Results go to the admin's browser only, never to the
    control plane or the model.
  - **Collection reads** of an installed feature (refine path) read the tenant's real records
    through the existing record authorization, read-only.
  - **Writes** go to an in-memory overlay seeded from the live reads (as
    `createPreviewPageClient` does with fixtures). **Actions** are dry runs: "Would run _Add internal
    note_ with …", never executed.
- **Role simulation** ("View as technician") always uses synthetic users and fixtures. We never
  impersonate a real member. In live mode the role switch shows "Simulated data for this role".
- A visible "Real data · nothing you do here is saved" banner.
- Tests: zero live writes and zero action executions (browser-observed, as the current preview
  test does), unauthorized resource refusal, a resource not in the draft refused, no bytes of live
  data in relay logs or control-plane requests.

### 9.2 Preview in place (drawer mode)

- When the drawer is open on a page with a slot or a `custom.page` that the draft touches,
  `EachformProvider` holds a **draft override** for this browser tab only. Slots and pages render
  the draft tree from the Studio session instead of the installed one, with a "Previewing draft"
  ribbon.
- Unpublished pages open at `/custom/<slug>?eachform-preview=<conversation>`. The page route
  resolves the draft through the relay, admin-only. Other users get the uniform 404.
- The override lives in client state and disappears when the drawer closes. The server never
  serves a draft to a non-author.

### 9.3 Exit evidence

E2E in both data modes, the override isolation test (a second browser as a member sees the
installed version), the a11y check of the ribbon, and ADR-0030 _Live preview_.

**Effort:** 5–8 engineer-days.

---

## 10. E5: A higher ceiling

Ship these in order. Each item passes the §13 checklist.

| #   | Primitive                              | What the tenant gets                                                                                                                                                   | Notes                                                                                                                                                                                                                                                                                |
| --- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | **Field types**                        | Date, date-time, number, money (integer cents plus currency), boolean, long text, enum, host-entity reference (job), user reference (via a host `users.list` resource) | Audit what `feature-plan` and the renderer already support, then fill the gaps. A money field is stored in integer minor units, as the spec requires. Adding an enum value must be `schema.additive`; today storage compatibility treats any enum change as breaking (found in E1-a) |
| 2   | **Board view**                         | Kanban grouped by an enum field. Dragging a card performs a granted `transition`                                                                                       | Uses the existing `transition` record operation and role checks. The renderer needs a host-mappable `board` component with keyboard alternatives                                                                                                                                     |
| 3   | **Summary view**                       | Metric tiles and grouped counts or sums ("12 needing attention", "$4,200 open quotes")                                                                                 | Needs bounded aggregates in the storage adapter: `count` and `sum` by an indexed field, with a cap. The same access filter as list (no counts leak hidden records). Adapter work in `packages/server-sdk/src/storage`                                                                |
| 4   | **Computed values and conditional UI** | "Days open", "Total = qty × price", "Show _Reason_ when status = rejected", "Required when kind = commercial"                                                          | Uses the pure expression subset (`react-sdk` `expressions.ts`). Evaluated identically in the renderer and server-side validation. No new runtime                                                                                                                                     |
| 5   | **Transitions with history**           | Status workflows: allowed moves, who may make each, and a record activity trail on the detail view                                                                     | Extends collection definitions with a transition table. History is append-only feature records written by the submit handler                                                                                                                                                         |
| 6   | **Record automations**                 | "When an issue becomes _escalated_, add an internal note to the job and set the owner to the supervisor"                                                               | Synchronous in the SDK's submit path after the record write commits. Same composition, idempotency and partial-outcome semantics as M3 action sequences. At most 3 steps, cannot trigger other automations, no schedules or external events in v1. Policy class `automation.added`   |

Out of scope for E5: scheduled jobs, external events, cross-feature references, arbitrary queries,
charts beyond tiles. They're tracked in the self-service roadmap.

**Exit evidence:** per-primitive tests across all layers, plus five new authoring eval prompts per
primitive; an e2e building an issue board with a summary and an automation from blank.

**Effort:** 12–18 engineer-days across the six items. Items 1–4 come first; 5–6 can slip past M5′
if needed.

---

## 11. E6: Reshape, not just add

This is the step from add-ons to adaptive. Start with the time-boxed feasibility experiment that
the final review requested, then productize only what the experiment proves.

**Status (2026-12-05):** E6-x done (`docs/phase4/e6x-region-experiment.md`). E6-p done on
`wp/e6-regions` (ADR-0031 accepted, with what changed from the sketch below): a tenant admin
rearranges the job page from Studio (Customize, then "Rearrange this job page": region editor or chat), previews it
in place, and publishes it after review. Follow-ups on `wp/e6-region-followups`: one plan can
rearrange a region and add guards (one artifact, the layout pinned beside the compiled guard), and
the one-layout refusals name the feature in the way as people see it, never by its id.
Navigation customization (§11.2) done on `wp/e6-nav` (ADR-0041, tentative: floors proposed): a
tenant admin arranges FieldOps's main menu from Studio ("Customize the menu" on Home, or "Arrange
this menu" under More), previews it in place, and publishes it; hiding one of FieldOps's entries
is reviewed under Recommended.
Page hierarchy (ADR-0039, from the owner's M5 run) done on `wp/adr39-nested-pages`: a page opened
only from one other page lives under it (`/custom/equipment/equipment-checkout`, old flat URLs
redirect) with breadcrumbs back; its forms return there after a save and say what they saved
("Checked out Torque wrench"), and lists offer a write link only on rows the host still accepts
records about (FieldOps: jobs that are not completed). Studio's `setAfterSave` turns the return
off or changes its page or message.

| §13 layer       | Replaceable regions (E6-p)                                                                                                                                                                                            |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol        | `hostBlock` and `columns` (1–3) ui-tree nodes; contract `region: { modes, blocks }`; plan `regions`; catalog region and block labels; installation index lists UI slots; `region.replace` facts; Rust and TS fixtures |
| Checker         | `plan.region.*` codes: a known region, blocks it offers, each at most once, 1–3 cells a row, at most 8 rows, views read-only through the region's access classes                                                      |
| Lowering        | `regions/<kebab>.json` per region, deterministic; plans without regions keep their digests; with guards, the template's `ui` names the layout and the build worker pins it                                            |
| Runtime and SDK | Runtime refuses misplaced layouts and a second occupant; `eachform.region()`, `block()`, `resolveRegion()` (index skip, 450 ms); `EachformRegion` with a host-mappable `Columns` and a default; host re-checks        |
| Catalog         | Region and blocks with labels and `places` edges; `doctor` leaves blocks to the host and fails on the removed experimental entry (EF0158)                                                                             |
| Authoring       | `replaceRegion` and its inverse, changelog lines, tool docs, seven evals                                                                                                                                              |
| Studio          | Region editor (drag and keyboard, hide and show, beside, 1–3 columns) next to the chat, in-place preview through `draftOverride`, plain review text                                                                   |
| Policy          | `region.replace`, review in every preset; management refuses a second layout at install, rollback, publish and restore; Console "How the page changes"                                                                |
| Tests           | Unit across layers; `regions.e2e.ts`, `studio-regions.e2e.ts` and `studio-region-guards.e2e.ts`; keyboard and screen reader (announcer) in the editor                                                                 |

| §13 layer       | Navigation customization (E6-n)                                                                                                                                                                                                                     |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Protocol        | Contract slot `menu: { entries, pages }`; catalog menu entries with labels, `reserved` and roles; plan `navigation`; `menu` ui-tree root; `navigation.arrange` and `navigation.hide` facts; Rust and TS fixtures                                    |
| Checker         | `plan.navigation.*` codes: a known menu, entries it declares and never reserved ones, pages only where it lists them, each link once, distinct group names, 24 items / 16 per group / 6 groups / 64 names, never empty                              |
| Lowering        | `navigation/<kebab>.json` per menu, deterministic; plans without one keep their digests; with guards, the template's `ui` names the profile and the build worker pins it                                                                            |
| Runtime and SDK | Runtime refuses a second profile; `eachform.navigation()`, `navEntry()`, `resolveNavigation()` (visibility before profile, index skip, 450 ms, default on any failure); `useNavigationMenu` with the draft in place                                 |
| Catalog         | Menu with entries, labels, roles and reserved marks; `doctor` EF0159 when no layout resolves a menu or a navigable page surface is in no menu                                                                                                       |
| Authoring       | `arrangeMenu` (its own inverse), changelog lines, tool docs, six evals                                                                                                                                                                              |
| Studio          | Menu editor (drag and keyboard reorder with announcements, rename in place, groups, hide and show, reserved entries locked with why) beside the chat, in-place preview, "Customize the menu" on Home and "Arrange this menu" in More                |
| Policy          | `navigation.arrange` presentation (permit under Recommended), `navigation.hide` of a host entry reviewed under Recommended, no floor; management refuses a second profile at install, publish, rollback and restore; Console "How the menu changes" |
| Tests           | Unit across layers; `studio-navigation.e2e.ts`; keyboard, focus and announcer checks in the editor                                                                                                                                                  |

### 11.1 Regions and host blocks

```tsx
// Host page: the provider marks a region and keeps its default
<EachformRegion name="job.details.main" context={{ jobId: job.id }}>
  <JobSummary job={job} />
  <JobChecklist job={job} />
</EachformRegion>
```

```ts
// Server: the region and the host blocks a replacement may place
eachform.region('job.details.main', {
  version: '1.0.0',
  context: JobRef,
  modes: ['replace'],
  blocks: ['job.summary', 'job.checklist', 'job.photos'],
});
eachform.block('job.summary', { props: JobRef, component: 'JobSummary' });
```

- **Host blocks** are provider components exposed to the renderer by name with typed props bound
  to the region's context. A replacement tree can arrange host blocks and feature views together:
  "put photos first, my equipment list beside the checklist, hide the summary". This is how a
  tenant reshapes the job screen while all data, permissions and operations stay the host's.
- **Exclusive occupancy:** at most one installed replacement per region per tenant. Conflicts
  surface at publish.
- **Fallback:** if the replacement is disabled, suspended, invalid or fails to render, the region
  renders its children (the provider default). The existing error boundary behavior covers this.
- Plan: `regions: { "job.details.main": { layout: [...] } }`, operation `replaceRegion`, policy
  class `region.replace` (floor: review in this plan).

### 11.2 Navigation customization

Built as ADR-0041 records (a host menu is a slot, entries are customizable unless `reserved`).

- The provider marks navigation entries `customizable` and keeps reserved ones fixed.
- A tenant's navigation profile reorders, renames, groups and hides customizable entries and places
  feature pages among them. It's stored as a tenant-owned feature with a navigation section, so it
  reuses publish, history and rollback.
- Hidden entries still enforce access server-side. Hiding is presentation, not authorization.

### 11.3 Steps

1. **Experiment (3–4 days), before M5′:** one region on job details, two host blocks, one trusted fixture
   replacement, another tenant unaffected, a denied actor, disable → default restored. Record what
   held and what didn't in `docs/` and ADR-0031 (tentative).
2. **Productize (5–8 days), after M5′:** SDK `region` and `block`, schema, renderer, Studio "Customize this
   page" (drawer opens on the region with its blocks in the preview), plan operations and policy
   class, navigation profile.

**Effort:** 8–12 engineer-days including the experiment.

---

## 12. E7: CLI and integration redesign

### 12.1 Package split

- New `packages/authoring` (`@eachform/authoring`, server-only): engine, adapters, prompt,
  `PlanOp`, `applyOps`, plan checker and lowering, evals. Move it from `packages/cli/src/authoring`
  and `packages/cli/src/plan` in behavior-preserving commits.
- The CLI depends on `@eachform/authoring`. Hosts import `@eachform/authoring`, never the CLI.

### 12.2 One project file

`eachform.json` at the app root, created by `init` or `link`:

```jsonc
{
  "app": "fieldservice",
  "environment": "development",
  "apiUrl": "https://manage.eachform.dev",
  "server": "src/eachform/server.ts",       // where createEachformServer lives
  "exports": { "contract": "eachform/contract.json", "catalog": "eachform/catalog.json" },
  "dev": { "kit": "…", "pins": { … } }     // replaces eachform.dev.json
}
```

The CLI reads `eachform.dev.json` and `eachform.local.json` with a deprecation notice for one
release. `--app` and `--env` become optional overrides everywhere.

### 12.3 Command model

**Integrator (frequent):**

| Command                        | Does                                                                                                                                                                                                                                                   |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `eachform init`                | Detects the framework (Next.js App Router first; anything else gets the Fetch-handler example) and the package manager. **Dry run by default**: lists the files and dependencies to add. `--apply` writes them, never overwriting without confirmation |
| `eachform link`                | Login if needed, pick or create the app and environment, write `eachform.json`                                                                                                                                                                         |
| `eachform dev`                 | Starts the local runtime (today's `dev up` with the kit resolved automatically), syncs the contract and catalog to the linked dev environment, maps a dev tenant, and prints the Studio URL. `--local` runs the full stack from pinned images          |
| `eachform doctor [--json]`     | All checks in §12.5. Stable codes, one remediation each, exit 1 on any failure                                                                                                                                                                         |
| `eachform check [--candidate]` | CI: contract and catalog drift, compatibility against installed features (Phase 4 P4-C/P4-G logic when it lands), exit 0/1/2                                                                                                                           |
| `eachform contracts sync`      | Export from the server module, then push and activate in dev (combines today's `push` and `activate`, and confirms in non-dev environments)                                                                                                            |

**Provider feature work and operations (occasional; the Console is primary):**

| Command                                                   | Replaces                                                                                                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eachform ship [<dir>] [--to <tenants>]`                  | `feature push` + `build start --wait` + `release approve` + `install` (as Phase 4 P4-O sketched), with confirmation and a summary of what will be signed |
| `eachform features` / `eachform status <feature>`         | `installations list`, `build status`                                                                                                                     |
| `eachform rollback <feature> --tenant <t>`                | `rollback` (reason prompted)                                                                                                                             |
| `eachform disable <feature> --tenant <t>`                 | `disable`                                                                                                                                                |
| `eachform templates offer <build>`                        | `studio offer` (fixtures path from the project file)                                                                                                     |
| `eachform reviews [approve\|refuse <id>]`                 | `publication list/approve/refuse`                                                                                                                        |
| `eachform policy show\|set\|simulate`                     | new (E1)                                                                                                                                                 |
| `eachform suites push\|list`, `eachform evidence <build>` | `suite …`, `evidence show` (unchanged semantics)                                                                                                         |
| `eachform plan check\|build`                              | unchanged, defaults from the project file                                                                                                                |

- **No copied digests by default.** A command resolves the target ("the latest successful build of
  `equipment-management`"), prints a plain summary (feature, version, permissions, tenants) and
  asks for confirmation. The command sends the digest it showed, so the server still binds exactly
  what the human saw. `--digest` pins it for CI, and `--yes` skips the prompt.
- **`guard-rollout report` is automated.** The server SDK's guard fleet (`guardFleetFromEnv`)
  reports stage, activate, refuse and suspend to management itself. The command stays as an
  operator override.
- Old commands remain as aliases that print the new form for one release, then are removed.
- Output: human by default; `--json` everywhere with documented schemas; errors carry
  `EF`-prefixed codes and one remediation line.

### 12.4 Host integration surface

- **One route:** `app/api/eachform/[...eachform]/route.ts` exporting `eachform.handler`, which
  dispatches slots, submit, pages, page-submit and Studio internally. It replaces the five route
  files. The existing per-route handlers remain exported as the escape hatch.
- **One server module** generated by `init`, with a single function left to the developer:

```ts
// src/eachform/server.ts (generated; the developer fills in resolveUser)
export const eachform = createEachformServer({
  ...projectConfig(), // app/env/origin from eachform.json + env
  resolveUser: async (request) => {
    // TODO(eachform): return the signed-in user's tenant, id and role, or null
  },
  studio: { canPublish: (user) => user.role === 'admin' },
});
```

`doctor` fails with `EF0101 resolveUser not implemented` until it's filled in.

- **Defaults first:** `defaultComponents` render everything without a component map. The host's own
  map is an opt-in override, as the final review asked.
- **Quickstart rewrite** around levels: Level 1 (slot plus read resource plus Studio), Level 2
  (pages plus storage), Level 3 (actions), Level 4 (guards plus runtime fleet). Each level has a
  standalone quickstart and an outside-the-repo smoke test. The runtime sidecar moves to the step
  where it's first required. **Honest note:** slots and pages resolve through the runtime today,
  so Level 1 still needs the sidecar until the SDK-local resolution experiment in the self-service
  plan (§5.2, deployment table) succeeds. `eachform dev` hides it locally in the meantime.

### 12.5 `doctor` checks (v1)

Package versions and peers; no server modules imported into client bundles; `eachform.json` valid
and linked; credentials present and scoped; `resolveUser` implemented and returning a tenant for a
test request; route mounted and reachable; origin and CSRF config; contract and catalog drift
(existing `refapp:contract-check` logic); every catalog component has a renderer mapping or
default; dev tenant mapped; runtime reachable and healthy (`runtimeHealth()`); installation index
status (`installationIndexStatus()`); schema conversion warnings (`schemaWarnings()`); Studio
endpoint answers `capabilities`. Only the checks for enabled levels run.

### 12.6 Exit evidence

CLI tests for the resolution, confirmation and alias behavior; `init --apply` on a fresh
`create-next-app` outside the repo, followed by `doctor` going green after one function; the
reference app migrated to the single route and project file; timing evidence against the
self-service plan's §10 targets; ADR-0032 _CLI project file and command model_.

**Effort:** 8–12 engineer-days (the package split is 1–2 of them).

---

## 13. Primitive checklist (E5, E6 and anything after)

A primitive isn't done until every row is done:

| Layer           | Done when                                                                                                        |
| --------------- | ---------------------------------------------------------------------------------------------------------------- |
| Protocol        | `feature-plan` (and manifest or UI tree if needed) schema extended additively; Rust and TS regenerated; fixtures |
| Checker         | Errors and warnings with stable codes; limits                                                                    |
| Lowering        | Deterministic; digest tests for unchanged plans                                                                  |
| Runtime and SDK | Renderer component with a default and a host-mappable name; server-side validation identical to the client       |
| Catalog         | Exposed with roles and descriptions; `doctor` detects missing mappings                                           |
| Authoring       | `PlanOp`s, inverse operations, changelog strings, tool docs, at least 5 eval prompts                             |
| Studio          | Preview, direct-manipulation affordance where sensible, plain-language review text                               |
| Policy          | Change-facts class and preset defaults                                                                           |
| Tests           | Unit across layers, one e2e, a11y for new UI                                                                     |

---

## 14. M5′: The breadth proof from the tenant's side

M5 as written requires "run each feature from a new Studio conversation", which today's Studio
cannot do (no create from blank). Redefine M5 to run after E1–E4, E5 items 1–4 and the E6 region experiment
(user, 2026-12-04):

- Freeze host, policy ("Recommended" preset), catalog, engine and model configuration (the
  self-service plan's §8 freeze rules apply unchanged).
- **You run it first** (user, 2026-12-04: build everything out and try it yourself before
  bringing in anyone else). You create, **from a blank Studio**, the five named features
  (installation compliance, equipment, quality scoring, issue tracking, team workspace), with no
  hand-written plans and no help from the CLI. The held-out request is written down by someone else,
  or by you before E3 starts, and sealed until the run.
- **An unfamiliar tester repeats it afterward**, as a separate run with its own report. This is when
  the self-service plan's §10 product validation (an outside developer and tenant admin) begins.
  It's out of scope for this plan's gate. There is no earlier outside-tester checkpoint.
- Also: one change that the policy routes to review and is approved in the Console, one denied
  breaking change, one rollback, and the E6 experiment's job-details reshape on the frozen host: a trusted
  fixture replacement, another tenant unaffected, and a clean fallback when disabled. A
  Studio-authored reshape waits for E6 productization after M5′.

| Metric                                          | Target                                      |
| ----------------------------------------------- | ------------------------------------------- |
| First prompt → usable preview                   | ≤ 60 s                                      |
| First prompt → live (in policy)                 | ≤ 15 min                                    |
| Provider human actions for in-policy changes    | **0**                                       |
| Host code, policy or engine changes per feature | **0**                                       |
| Admin turns per feature                         | Recorded (no target yet)                    |
| Held-out request expressible                    | Pass/fail with the limiting primitive named |

---

## 15. Sequencing and work packages

```
E1 policy ──────────────┐
E2 studio package ──────┼─► E3 authoring ─► E4 preview ─► E5 (1–4) ─► E6 experiment ─► M5′ ─► E6 productize
E7a package split ──────┘        │                                                    │
E7b CLI/init/doctor ─────────────┴──────────────── (parallel) ────────────────────────┘
E7c dev images ──────────────────┘
```

| WP     | Branch                     | Owns                                                                                                                                                                        | Depends on  | Days |
| ------ | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ---- |
| E1-a   | `wp/e1-change-facts`       | `protocol/schemas/change-facts*`, `crates/protocol`, `packages/protocol`, `apps/management/src/actions/studio_review.rs`                                                    | —           | 2–3  |
| E1-b   | `wp/e1-publish-policy`     | `apps/management` (policy models, migrations, `actions/publish_policy.rs`, publication decision path, Console pages), `packages/cli` (`policy`, `reviews`)                  | E1-a        | 4–6  |
| E1-c1  | `wp/e1-console-experience` | `apps/management/resources/js/**`, Console web handlers and `routes/web.rs`, `apps/management/tests/ui_*` (no policy, no protocol)                                          | —           | 4–6  |
| E1-c2  | `wp/e1-console-policy`     | Console pages for the publish policy, review decisions and activity; their web handlers and UI tests                                                                        | E1-b, E1-c1 | 3–4  |
| E7-a   | `wp/e7-authoring-package`  | new `packages/authoring`, `packages/cli/src/{authoring,plan}` (move), reference `studio-authoring.ts` import                                                                | —           | 1–2  |
| E2     | `wp/e2-studio-package`     | new `packages/studio`, `packages/server-sdk/src/studio*.ts` (`canPublish`), reference `app/(app)/studio`, layout launcher                                                   | E7-a        | 5–8  |
| E3-a   | `wp/e3-plan-ops`           | `packages/authoring` (`PlanOp`, `applyOps`, changelog, evals)                                                                                                               | E7-a        | 4–5  |
| E3-b   | `wp/e3-tool-authoring`     | `packages/authoring` (engine, adapters, prompt), `packages/server-sdk` (SSE relay, `ops` operation), `packages/studio` (stream, edit mode)                                  | E2, E3-a    | 4–6  |
| E3-c   | `wp/e3-blank-features`     | `apps/management` (tenant-owned conversations and candidates without base; offers listed as templates and installed through the policy), reference e2e                      | E1-b, E3-a  | 3–4  |
| E4     | `wp/e4-live-preview`       | `packages/react-sdk` (live preview client, draft override), `packages/server-sdk` (`preview/resolve`), `packages/studio`                                                    | E3-b        | 5–8  |
| E7-b   | `wp/e7-cli`                | `packages/cli` (project file, `init`, `link`, `dev`, `doctor`, `check`, `ship`, aliases), `packages/server-sdk` (single handler, guard-fleet reporting), `docs/quickstart*` | E7-a        | 8–10 |
| E7-c   | `wp/e7-dev-images`         | `infra/` (pinned images of management and the build worker, compose file for `eachform dev --local`); root `mise.toml` and CI changes requested in the report               | —           | 2–3  |
| E5-1…4 | `wp/e5-<primitive>`        | per §13 across protocol, authoring, react-sdk, server-sdk storage, studio                                                                                                   | E3-b        | 9–13 |
| E6-x   | `wp/e6-region-experiment`  | `packages/react-sdk`, `packages/server-sdk`, reference job page, `docs/`                                                                                                    | E5-1        | 3–4  |
| E6-p   | `wp/e6-regions`            | as above plus protocol, authoring, studio, management policy class                                                                                                          | E6-x review | 5–8  |
| M5′    | `wp/m5-breadth-proof`      | `tests/e2e`, `docs/m5/`                                                                                                                                                     | E1–E5, E6-x | 5–7  |

**Totals (rough):** about 65–95 engineer-days end to end, or about 35–50 days on the critical path
with two parallel lanes. Following the standing limits, run **no more than two worktree agents
with Rust builds at once**. E1-b is the Rust-heavy package; E2, E3, E4 and E7 are TypeScript-heavy
and pair well with it.

**Waves (started 2026-12-04).** One subagent per work package, at most two running at once (the
standing limit on this machine). The Console is first because it's the top priority:

1. E1-a (change facts) ∥ E1-c1 (Console experience foundation).
2. E1-b (publish policy) ∥ E7-a (authoring package split).
3. E1-c2 (Console policy screens) ∥ E2 (Studio package).
4. E3-a ∥ E3-c, then E3-b ∥ E7-b, then E7-c ∥ E4.
5. E5 items 1–4 (two at a time), then E6-x, then M5′, then E6-p.

**Frontend rule.** Every work package that adds or changes UI (Console, Studio, reference app,
renderer components) loads the `frontend-design` skill before designing and follows it. It also
saves screenshots of every new or changed screen (light, dark, narrow) for the orchestrator's
review before merge. The orchestrator checks the result for experience quality, not only tests.

---

## 16. What we pause or defer

- **New lifecycle rigor** beyond what these tracks need: more evidence kinds, fence variants and
  Phase 4 compatibility work past `eachform check`. Existing guarantees stay and are maintained.
- **Phase 4 P4-A** (`defineFeature` TSX authoring for vendors). Tenant authoring through plans is
  the product path. Vendor TSX authoring can return after M5′.
- **Iframe-hosted Studio, non-React hosts, events from host domain changes, scheduled automations,
  cross-feature dependencies and arbitrary code modules**, all in the self-service roadmap.
- **External tenant authoring** stays behind the M6 readiness review. Auto-publish in this plan is
  exercised on internal and design-partner tenants.

---

## 17. Risks

| Risk                                                                               | Mitigation                                                                                                                                                   |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Auto-publish lets a bad change reach a tenant's whole team                         | Floors (guards, breaking schema), caps and rate limits, instant tenant rollback, provider suspension, activity feed, conservative preset available           |
| Change facts miss a class of change, so the policy approves something it shouldn't | Facts derive from the artifact diff with an **"unclassified change" fact that maps to `review`**: anything the deriver doesn't understand is never permitted |
| Tool-based authoring is less reliable than expected                                | Eval harness from day one; single-shot fallback; operations make failures smaller and repairable                                                             |
| Live preview leaks data                                                            | Admin-only, read-only, no control-plane or model path, synthetic role simulation, explicit tests on logs and requests; provider can switch to synthetic      |
| Drawer preview in place adds client complexity                                     | Override is client-only and tab-scoped; shipped after the drawer itself works (E4 after E2)                                                                  |
| Vocabulary creep makes the plan schema unmanageable                                | §13 checklist, explicit E5 list, schema additions behind `planVersion` negotiation                                                                           |
| Laravel Rust beta limits for new tables and queues                                 | Read the bundled version-matched skills before migrations; prove with compile and tests; stop and record if blocked (standing rule)                          |
| Moving Studio out of the reference app breaks e2e                                  | Move first with identical behavior (E2 step 1), then redesign                                                                                                |

---

## 18. ADRs to write

| ADR  | Title                                    | Status at write time               |
| ---- | ---------------------------------------- | ---------------------------------- |
| 0027 | Publish policy and auto-publish          | Proposed with E1                   |
| 0028 | Studio package and placement modes       | Proposed with E2                   |
| 0029 | Plan operations and tool-based authoring | Proposed with E3                   |
| 0030 | Live preview and preview in place        | Proposed with E4                   |
| 0031 | Replaceable regions and host blocks      | **Tentative** until the experiment |
| 0032 | CLI project file and command model       | Proposed with E7                   |

---

## 19. Open questions for review

None. All the questions raised in review were answered on 2026-12-04 and are recorded in §2: live
preview defaults to `live-read-only`; we build images for `eachform dev --local`; the E6 experiment
runs before M5′; templates are installed and then refined (no forks in v1); and actions use a
per-action "without review" switch instead of an effect taxonomy.
