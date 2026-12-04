# ADR-0014: Static Astro marketing site, isolated from the product stack

- **Status:** tentative (built and tested locally; not deployed)
- **Date:** 2026-12-03
- **Spec refs:** marketing site plan (owner-supplied, December 2026); product status from
  `docs/eachform-self-service-implementation-plan.md` §3

## Context

eachform.io needs to explain the product, show the customer experience and recruit design
partners while the product is pre-release. It must build and deploy without the management app,
runtime, databases or a Rust toolchain, stay readable without JavaScript, and never overstate
what exists. The workspace is on TypeScript 7; Astro's checker (`@astrojs/check` 0.9.12) peers
on TypeScript ^5 || ^6.

## Decision

- `apps/marketing` is an Astro 7.4.14 site with `output: 'static'` and no SSR adapter. React
  19 hydrates only the FieldOps concept demo (`client:visible`); code tabs and the form are small
  inline scripts over server-rendered HTML that already works without them.
- The site uses a named pnpm catalog, `catalog:marketing`, for TypeScript 6.0.3. Only this app
  uses it; every other package stays on the default catalog's TypeScript 7.
- Every claim carries one of four statuses (Built, In development, Roadmap, Concept demo) from
  `src/lib/status.ts`; capability and guarantee claims live in `src/lib/claims.ts`, reviewed
  against the repository. Code samples marked Built are abbreviated from the reference app.
- Content-Security-Policy comes from Astro's `security.csp` (a meta tag with hashes of every
  inline script and style). Shiki's inline token styles are rewritten to classes by a
  transformer so the policy needs no `unsafe-inline`. `public/_headers` adds the directives a
  meta tag can't carry.
- Lead capture goes to an owner-chosen hosted form service set at build time. A build with an
  endpoint but without processor, retention and contact details fails; a build without an
  endpoint shows the form disabled. A development stub exists only behind
  `PUBLIC_EARLY_ACCESS_STUB=true` and is refused for indexable builds.
- Hosting target is Cloudflare Workers static assets (`wrangler.jsonc`, assets only). Nothing is
  deployed, and no DNS is changed, without the owner's approval.

## Alternatives considered

- Building pages inside the management app (Inertia): couples a public site to the control
  plane's deploys and runtime.
- Next.js static export: workable, but ships a client runtime for every page.
- Skipping `astro check`: leaves `.astro` templates untyped. The second TypeScript version is
  confined to one app and can be dropped when `@astrojs/check` supports TypeScript 7.
- Prism instead of Shiki for CSP compatibility: an extra dependency and theme for six snippets.

## Consequences

- `mise run check` builds the site (`ts:marketing`). Browser tests run in
  `.github/workflows/marketing.yml`, only when marketing inputs change.
- Two TypeScript versions exist in the lockfile until `@astrojs/check` moves on.
- Site copy must be updated when product status changes; `src/lib/claims.ts` is the place.

## Verification

`mise run ts:marketing` and `mise run marketing:e2e` (43 browser tests: routes, metadata, links,
404, robots/sitemap, overflow at three widths, the three demo scenarios with keyboard tabs,
no-JS rendering, form validation/success/failure/spam trap, and axe on every route at desktop and
mobile). Results are recorded in `apps/marketing/README.md`. Not yet verified: a production
deploy, Cloudflare's live header behaviour, a real form submission and Lighthouse lab runs.
