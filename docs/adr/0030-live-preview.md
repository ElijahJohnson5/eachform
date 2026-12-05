# ADR-0030: Live preview

- **Status:** proposed
- **Date:** 2026-12-05
- **Spec refs:** experience plan §9 (`docs/plans/adaptive-experience-plan.md`), §6.3 (`preview.data`); ADR-0023, ADR-0027, ADR-0028, ADR-0029, ADR-0033

## Context

Studio previewed a draft only on the provider's sample data ("Sample rooftop inverter swap"),
in a frame inside Studio. Admins could not tell whether a change would work for their own
jobs, and the frame was not the page their team uses. The experience plan (§9) asks for two
things: preview with the organization's real records, read only, by default
(`preview.data: live-read-only`, a provider can switch an environment to `synthetic`); and, in
drawer mode, the draft shown in place on the app's own page.

The constraints do not move: nothing a preview does is saved or executed; live data never
reaches the control plane or the model, and never a log; no one but the author sees a draft;
the host owns identity and authorization.

## Decision

1. **The relay resolves a whole draft page, as the admin, on the host.** A new relay operation,
   `POST authoring/conversations/<id>/preview` with exactly
   `{ source: 'draft' | 'working', turnId?, slug, pageContext }` (scalars only, 8 KiB), answers
   `{ page: { slug, title, panel } }`, a uniform 404, or a 409 with a reason. The relay:
   - opens a control-plane session (admin only, `resolveAuthor`) and reads the environment's
     `preview.data` from `GET /api/v1/studio/capabilities` (new member `preview: { data }`); not
     `live-read-only` is a 409 `preview_not_live`;
   - opens a second session and reads the conversation **from the control plane**, takes the
     draft (or the admin's running turn's provisional draft) and the page by slug. The tree comes
     from there, never from the browser;
   - hands it to the host (`StudioPreviewSource`, from `createEachformServer().studioPreview`),
     which re-resolves the host context (same tenant and actor, still an admin), validates the
     tree, refuses any resource the catalog does not mark authorable, checks the page audience
     and the host's page rule, and runs the ordinary page pipeline with the host's own
     `authorize` and `resolve`. Collection reads use the tenant's records only for a feature
     installed at the conversation's base (refining); stores are read-only (create, update and
     save throw). A collection the installed feature doesn't have reads as empty.
   - logs `eachform.studio.preview_served` / `preview_withheld` with trace, feature, page,
     surface and reason only. No value of a read is logged or sent to the control plane.
2. **The browser never writes or runs.** `createLivePreviewPageClient` (`@eachform/react`) reads
   pages through a `read` function (Studio's relay call) and keeps form writes in an in-memory
   overlay seeded from the last live read; transitions are checked against it; actions are dry
   runs described in words ("Would run Add internal note with job ID “job-1” and Note “…”.").
   A submit composes on the cached read: no second request.
3. **Role simulation is synthetic, always.** The live preview's first "See it as" choice is
   "You, with your data"; each sample role uses the draft's sample data ("Simulated data for
   this role"), never an impersonation of a member. The banner over a live preview is
   "Real data · nothing you do here is saved"; captions say "Draft 2, real data" or
   "…, sample data".
4. **Preview in place is a tab-local override.** `draftOverride` (`@eachform/react`) is a
   module store; while the Studio drawer is open on a draft (saved or provisional), Studio sets
   `{ id, feature, slugs, label, note, client }` and `EachformPage` renders that client's page for
   those slugs (the same data rules: live read only, or sample data) inside a
   "Previewing draft" ribbon (`<section aria-labelledby>` naming the draft and the data). It
   never falls back to the installed page while it is set. Closing the drawer, leaving the
   draft or another draft taking over clears it; nothing is stored or sent to the server.
   "See it on the page" steps the drawer aside to a small non-modal "Back to Studio" bar
   (Escape comes back).
5. **Unpublished pages at `?eachform-preview=<conversation>`.** The host's page route renders
   `StudioDraftPage` for that query, after its own check that the person may use Studio
   (FieldOps: admin; anyone else, or a malformed id, gets the route's ordinary 404). The
   component reads the draft and its pages through the relay (admin only, again), and its links
   keep the parameter. Studio links there when the host gives `draftPagePath`.
6. **List rows have actions.** `ListItem` gets `actions` (a row's trailing links), so a list's
   "Tools on loan" link sits at the end of its row instead of under it as loose text. Pre-1.0
   contract change: hosts with their own `ListItem` should render `actions`.

## Alternatives considered

- **Per-resource `preview/resolve` from the browser** (the plan's sketch). The browser would
  name resources and inputs; the relay would have to re-derive from the draft which ones are
  allowed, and the data tree binding would run in the browser on raw resource results. Resolving
  the whole page on the host keeps the draft tree out of browser hands, reuses the production
  pipeline (authorization, audience, page rule, `page-response` validation) and gives one place
  to refuse.
- **Sending the draft tree from Studio to the relay.** Simpler, but then the browser decides
  what is read; the relay reading the conversation from the control plane costs one more
  session and keeps the guarantee.
- **Impersonating a member for "See it as".** Rejected (plan §9.1): it would show a real
  person's records under someone else's authority.
- **A server-side draft cookie for preview in place.** It would make the server serve drafts on
  ordinary routes and survive the drawer; a tab-local override cannot leak to another tab,
  browser or person.

## Consequences

- An admin sees a draft with their own jobs, and on the page itself, without anything being
  saved, run or shown to anyone else.
- **Author means admin of the organization.** Conversations are tenant-scoped in the control
  plane, so the relay can only check "an admin of this tenant", not "the admin who wrote it".
  Per-actor conversation scoping is a control-plane change (tentative, not done here).
- **Slots are not overridden in place**: plans have no slot contributions until E6; the override
  covers `custom.page` slugs.
- "Collections of the installed feature" is approximated by the feature's installed storage when
  the conversation is current; a provider base without a plan reads no live records.
- A preview costs two control-plane sessions per page read.
- The `@eachform/react` bundle bound rose from 60 to 64 KB (live client, override, ribbon).

## Verification

- Unit: `packages/react-sdk/src/preview-live.test.tsx`, `draft-page.test.tsx`;
  `packages/server-sdk/src/studio-preview.test.ts`, `studio-preview-relay.test.ts` (the control
  plane sees exactly sessions, capabilities, sessions, conversation; no live bytes);
  `packages/studio/src/live-preview.test.tsx`, `drawer.test.tsx`;
  `apps/management/tests/api_studio.rs` (`studio_capabilities_follow_the_environment_preview_policy`).
- E2E: `tests/e2e/src/studio-live-preview.e2e.ts` — live preview with no write or action leaving
  the browser, sample roles, refusals (page not in the draft, a member, another organization,
  extra members), `?eachform-preview=` (admin sees it, member 404), no live data in the control
  database or any service log, the draft in place behind the drawer while a member sees the
  installed page, and `synthetic` mode.
