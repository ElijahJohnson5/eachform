# ADR-0028: Studio package and placement modes

- **Status:** proposed
- **Date:** 2026-12-05
- **Spec refs:** experience plan §4.1, §5, §7 (`docs/plans/adaptive-experience-plan.md`); ADR-0020, ADR-0023, ADR-0024, ADR-0025, ADR-0027

## Context

Studio, where a customer's administrator changes their app, lived in the reference app's
`app/(app)/studio/*` and was styled with that app's Tailwind classes. A second host would have
had to copy it. It also showed what the system does rather than what the admin wants: a
"Workspace connection" card with tenant, app and environment ids, a test-only "Save sample
draft" button, a turn counter, builds, offers and digests, and one long page per feature.

The experience plan (§7) asks for a product: a prompt to say what to change, the organization's
customizations and the provider's templates, an Editor with the conversation next to the
preview, one status model with the Console's words, and History with restore. Hosts need to
place it as a page (a settings screen) or open it over any screen (a "Customize" button on a
job page) without giving it their router. Who may publish is the host's decision.

## Decision

1. **A package, `@eachform/studio`**, browser only. It talks only to the host's same-origin
   Studio relay (`@eachform/server/studio`), never to the control plane. Feature previews render
   through the production page renderer and the host's component map (`components`), so a
   preview looks like the published change. Studio's own markup uses `ef-` classes and
   `@eachform/studio/styles.css`; it does not depend on the host's CSS framework.
2. **One app, two placements.** `<EachformStudio mode="page" />` renders Studio as a page;
   `<EachformStudioDrawer />` renders it in a right-hand drawer, opened by `<StudioLauncher />` or
   `useStudio().open({ surface, context })` from anywhere on the page. Both mount the same
   `StudioApp`, which routes Home, Editor, an offered version and History in its own state and
   never touches the host's router or URL. The launcher talks to the drawer through a
   module-level store, so hosts don't wrap pages in a provider. `surface` and `context` are hints
   for Studio; the relay never trusts them.
3. **The drawer is a modal dialog.** Labelled, focus moves in and is trapped, Escape closes it
   and focus returns to the launcher. It is resizable by pointer and by arrow keys, and the
   width is remembered in the browser. At narrow widths the Editor shows tabs (Chat, Preview,
   Changes). After the first open it stays mounted (hidden), so closing doesn't lose a
   conversation.
4. **One status model** (`status.ts`), used by every screen:
   - Draft ("your team doesn’t see it until you publish"; other admins of the organization can open it), then Checking.
   - Ready to publish, or "Ask an admin to publish".
   - Waiting for review, Publishing, Live.
   - Blocked (one sentence and one action), Denied (reason and alternative), Refused, Failed,
     Turned off.

   Pill words match the Console's, except that its Deploying reads Publishing here (the admin's
   word for the step). The publish policy (ADR-0027) is shown when the control plane
   sends a decision, and Studio does without one when it doesn't:
   - The publish dialog says what the preview's predicted decision means: live right away, a
     review first (with the reasons), or not allowed. A predicted denial hides Publish and
     shows the alternatives.
   - A `policy_denied` refusal shows its reasons and alternatives.
   - A request's decision words Waiting for review and Denied.

5. **Publishing is one button.** Publish builds exactly the current draft (ADR-0024), and the
   dialog shows what the checked version changes. Publish in the dialog requests it with the
   binding the relay gave. Builds, offers, bindings, generations and lineage appear only under
   "Technical details", and only when the host passes `showTechnicalDetails`.
6. **canPublish.** The host's `resolveAuthor` may return `{ context, canPublish }`, and only a
   literal `false` withholds publishing. The relay reports it in `capabilities` and re-checks it
   on every publication and rollback. A refusal is a 403 `studio_publisher_required` before any
   session exchange. Studio hides Publish and Restore and says "Ask an admin to publish".
   Amended in DF-8c: `canDraft` works the same way for drafting (`{ context, canDraft }`, only a
   literal `false` withholds it). The relay reports it in `capabilities` and re-checks it on every
   authoring and draft request (403 `studio_drafter_required`); Studio hides the prompt box and
   every way to start or change a draft, and keeps what is live and its history.
   Amended in DF-8d: reading a saved draft is not drafting, and checking one is publishing, so a
   publisher ships what a drafter saved (D8). Listing the tenant's saved drafts waiting to be
   published (`GET authoring/conversations`), opening a conversation and previewing its saved
   draft need `canDraft` or `canPublish` (else 403 `studio_publisher_required`); checking a saved
   draft (`candidates`) needs `canPublish`, on its build session too; turns, edits, new
   conversations and a running turn's preview stay drafting. A check names the draft version the
   browser saw, and the relay refuses 409 `stale_draft` unless it is still the saved one. Studio
   gives someone who may publish but not draft **Drafts waiting to be published** on Home, each
   opened read only with its changes, its preview and Publish.
7. **Connection problems are one full-screen state** with one action (Try again, or Reload
   Studio after the organization changed in another tab). Studio refreshes when the tab regains
   focus, so a stale tab is refused (409 `studio_context_changed`) and cleared before it can act.
8. **`@eachform/react` default components** become usable without a host design system:
   - Lists render as rows, with an empty state.
   - Key-value pairs sit side by side.
   - Badges are pills with humanized enum values.
   - There is a `DefaultLoading` placeholder.

   The CSS ships as a string (`defaultStyles` from `@eachform/react/styles`) for a `<style>`
   element or a shadow root. The SDK packaging contract only allows typed exports under
   `dist/`, so there is no CSS file export yet. The renderer contract and class names are
   unchanged.

## Alternatives considered

- **Keep Studio in each host app.** Every host would rebuild the same flows and drift from the
  status model and the relay's security checks. Rejected.
- **Studio in an iframe served by the control plane.** Strong isolation, but previews could
  not use the host's components, and the identity and authorization model (the host owns
  identity and the relay) would need a second channel. Rejected for now.
- **Styling through the host's Tailwind or a CSS-in-JS runtime.** It ties Studio to one
  framework, or adds a runtime and style injection. Plain CSS with custom properties works
  everywhere and is easy to theme.
- **Routing through the host's router.** It would leak Studio's screens into host URLs and need
  an adapter per framework. Internal routing keeps Studio portable; deep links can come later
  as an explicit prop.
- **Auto-building every draft.** It is simple to explain, but builds are limited per
  conversation (ADR-0024). Publish builds on demand instead.

## Consequences

- A host mounts Studio in about 20 lines. The reference app has a Customize button on the job
  page, the drawer in its authenticated layout, and a settings page in page mode.
- The relay's answers are the contract Studio reads (`read.ts`). New relay fields are optional,
  so an older relay still works: it reports no `canPublish` (publishing allowed) and no
  `authoring` (the host passes `authoringFeatures`).
- Gaps, for later work packages:
  - The features endpoint carries no actor ("who") for revisions and requests.
  - There is no conversation listing: Studio remembers the open conversation per feature in
    `localStorage`, keyed by the relay instance (tenant and actor).
  - A non-publisher cannot hand a draft to an admin.
  - The features endpoint lists only features the provider offers to the organization. A
    feature installed without a Studio offer doesn't appear on Home.
  - A request's state in the features list can lag the build's publication state for a poll.
  - "Create something new" (E3) joins Home's prompt as its first choice.
  - The Console still injects its own preview CSS. Adopting `@eachform/react/styles` there is a
    follow-up (E1 owns the Console).
- Package DOM tests run in Node's vitest project with a per-file `jsdom` pragma until the root
  config gives `packages/studio` a jsdom project.

## Verification

- `packages/studio` tests:
  - Status mapping (`status.test.ts`).
  - The publish policy in the publish dialog (`decision.test.tsx`).
  - Following a conversation in the background (`editor-state.test.tsx`).
  - Page mode (`studio.test.tsx`): connect, connection states, prompt, publish states,
    canPublish, technical details gating, history and restore.
  - Drawer (`drawer.test.tsx`): launcher, dialog semantics, Escape and focus return, focus trap,
    keyboard resize and remembered width, `useStudio`.
- `packages/react-sdk` tests: `components.test.tsx`, plus the existing renderer and a11y suites.
- Server SDK tests: `studio-author.test.ts` for canPublish normalization, reporting and
  per-publish re-check.
- Managed e2e suites in both placements: `studio.e2e.ts`, `studio-authoring.e2e.ts`,
  `studio-publish.e2e.ts`, `studio-draft-publish.e2e.ts` and `studio-refine.e2e.ts`.
- The packed tarballs install into a Next.js app outside the workspace, which renders page mode
  against a stubbed relay.
