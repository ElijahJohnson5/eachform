# eachform.io marketing site

The static marketing site for Eachform: an [Astro](https://astro.build) 7 app that builds to
plain files in `dist/`. It needs no database, runtime, management app or Rust toolchain, and it
reads fine with JavaScript off. Design and stack decisions: [ADR-0019](../../docs/adr/0019-static-marketing-site.md).

**Status:** built and tested locally. **Not deployed.** Launch needs the owner decisions in
[Launch blockers](#launch-blockers).

## Commands

Run from the repository root (tools are pinned by mise; dependencies come from the workspace):

```sh
mise run marketing:dev           # http://localhost:4321, early-access form in stub mode
mise run ts:marketing            # astro check + static build into apps/marketing/dist
mise run e2e:browsers            # once: Chromium for Playwright (shared with tests/e2e)
mise run marketing:e2e           # browser tests (builds the site itself)
mise run marketing:launch-check  # fails until production configuration is complete
```

Inside `apps/marketing`: `pnpm run dev | build | preview | check | test:e2e | check:launch`.
`node scripts/screenshots.ts <dir> [paths] [widths] [light,dark]` writes full-page screenshots of
the built site (default 1440, 820 and 390 px wide, light) and reports console errors and
horizontal overflow. `node scripts/og-image.ts`
regenerates the committed social card `public/og/eachform.png`.

## What's here

| Path                                | What                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------- |
| `src/pages/`                        | `/`, `/product/`, `/developers/`, `/early-access/`, `/privacy/`, `404`, `robots.txt`         |
| `src/components/demos/`             | FieldOps concept demo: the only React island (`client:visible`)                              |
| `src/components/sections/`          | Feature tour, integration diagram, guarantees, what's next, closing CTA                      |
| `src/components/common/`            | Status pills, code tabs, the mark, the theme switch, `Shot` (a framed product screenshot)    |
| `public/product/`                   | Real product screenshots (WebP) from the repository's end-to-end suites; see below           |
| `src/lib/claims.ts`                 | Every capability and guarantee claim with its status. Change status here                     |
| `src/lib/status.ts`                 | The four labels: Built, In development, Roadmap, Concept demo                                |
| `src/lib/code-samples.ts`           | Code shown on the site: abbreviated from `apps/reference-field-service` and the quickstart   |
| `src/lib/demo-data.ts`              | Synthetic FieldOps data, scripted Studio text and policy outcomes, the board's granted moves |
| `src/lib/site-config.ts`            | Build-time configuration (below); refuses inconsistent settings                              |
| `src/styles/global.css`             | Light and dark tokens shared with the Console, and the few shared component classes          |
| `public/_headers`, `wrangler.jsonc` | Cloudflare Workers static assets: response headers and assets-only config                    |
| `tests/e2e/`                        | Vitest + Playwright against the built site, served like a static host                        |

### Design

The site wears the product's design: the Console's tokens (`apps/management/resources/css/app.css`)
for paper, ink, rules and status colours, its type (Atkinson Hyperlegible Next and Mono, chosen
there so ids and digests stay legible), its mark and its status pills. Colour means the same thing
everywhere:

- **ink** is the provider's app and the primary action;
- **violet** (the Console's "seal") is Eachform's accent: links, focus, what Eachform checks;
- **marker yellow** is what a customer built, the colour Studio gives a draft;
- a diagonal **hatch** marks anything illustrative (the concept demo).

Type uses one scale, defined in `src/styles/global.css` and anchored to the Console's 15px interface
text. Body text is 16px. The other steps are `text-meta` (13px: captions, labels), `text-small`
(15px: secondary copy), `text-lede`, `text-title` (card and step headings), `text-headline`
(section headings, at most 40px) and `text-display` (page headings only, at most 68px). Use these
steps, not arbitrary sizes. Only a page's own heading is meant to be large.

Light and dark, like the Console and Studio: the site follows the system setting, and the theme
switch in the header and footer pins one (`.light` / `.dark` on `<html>`, kept in localStorage and
applied by an inline script before the first paint; `/privacy/` says so). Code panels and the
architecture diagram's "your infrastructure" zone are dark in both themes. When you change a token,
change it in both themes and run the axe tests, which check both.

Studio is not restyled here on purpose: it renders inside each provider's app and takes the host's
look through its `--ef-*` custom properties.

### Product screenshots

`public/product/*.webp` are real screens, never mock-ups: the pre-release build running against
the reference app (FieldOps, fictional) with test data, captured by the repository's end-to-end
suites. Studio's replies in them come from the scripted model, and the site says so. To refresh
them (needs `infra:up`, `e2e:browsers` and Docker):

```sh
E2E_SCREENS=<dir> mise run e2e:managed -- src/studio-page-home.e2e.ts src/studio-board.e2e.ts \
  src/studio-summary.e2e.ts src/studio-navigation.e2e.ts src/studio-nested-pages.e2e.ts
```

Then crop and convert to WebP (quality 84), keeping the names: `studio-board-draft` from
`after/preview-live-dry-run`, `studio-page-home` from `after/job-page-home`, `studio-job-page` from
`after/job-page-draft-in-place`, `studio-history` from `after/job-page-history`, `app-board` (top
700 px) from `after/app-board-desktop`, `app-summary` (top 460 px) from `after/app-summary-desktop`,
`studio-menu` and `studio-menu-dark` from `after/studio-menu-editor(-dark)`, `studio-publish` from
`after/studio-publish-dialog` and `console-review` (top 560 px) from `after/console-review`. Update
the alt text when a screen changes. Don't show a screen whose capability isn't Built.

### Honesty rules the site follows

- Each capability is **Built** (implemented and tested in the pre-release code; not generally
  available), **In development** (in the current plan, not finished) or **Roadmap**. Where a
  section is all Built (the feature tour, the guarantees, the building blocks), it says so once
  and only unfinished items carry a label; everything unfinished is gathered in "What's next".
  Statuses were reviewed against `main` on 2026-12-06, after the E1–E7 work packages, E6-p
  regions, navigation profiles and nested pages: the code and tests behind each claim, and the
  scripted M5′ rehearsal (`docs/m5/rehearsal/report.md`).
  No recorded run with a real model has happened yet, and the site says Studio's tests use a
  scripted one. Re-review after the owner's M5′ run.
- The demo, the hero illustration and target code are marked **Concept demo** or illustrative,
  with a diagonal hatch. Nothing calls a model or a server; Studio's text is fixed. Each demo
  request mirrors one the real Studio handled in the M5′ rehearsal: the equipment tracker goes
  live under policy, the issue board goes to review (board moves), and installation compliance
  goes to review (an action off the no-review list) with the blocking rule declined in Studio's
  own words. Don't add a demo request today's primitives can't express.
- No install commands, testimonials, logos, counts, pricing, dates or certifications. No links to
  pages or products that don't exist (the link test enforces internal-only links).
- The SDK packages are private; code samples say so beside the code.

## Configuration

All values are public `PUBLIC_*` build-time variables; none is a secret (it's a static site).
Set them in the deployment's build environment, never in committed files.

| Variable                                    | Effect when set                                                                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_SITE_INDEXABLE=true`                | Production only. Pages say `index, follow`; robots.txt allows crawling and lists the sitemap. Otherwise every page is `noindex` and robots.txt disallows everything |
| `PUBLIC_EARLY_ACCESS_ENDPOINT`              | `https://` URL of the hosted form service. Enables the form and adds its origin to the CSP's `form-action` and `connect-src`                                        |
| `PUBLIC_EARLY_ACCESS_PROCESSOR`             | Required with the endpoint: the service's name, shown on `/privacy/`                                                                                                |
| `PUBLIC_EARLY_ACCESS_PROCESSOR_PRIVACY_URL` | Optional link to the service's privacy policy                                                                                                                       |
| `PUBLIC_EARLY_ACCESS_RETENTION`             | Required with the endpoint: the retention sentence `/privacy/` shows                                                                                                |
| `PUBLIC_CONTACT_EMAIL`                      | Required with the endpoint. Shown in the footer and privacy page; a fallback on the closed form                                                                     |
| `PUBLIC_SITE_OPERATOR`                      | Legal entity named on `/privacy/`                                                                                                                                   |
| `PUBLIC_HOSTING_PROVIDER`                   | Host named on `/privacy/` (request logs)                                                                                                                            |
| `PUBLIC_EARLY_ACCESS_STUB=true`             | Local development only (`pnpm run dev` sets it): the form validates and shows its states but sends nothing. Refused when `PUBLIC_SITE_INDEXABLE=true`               |

Without an endpoint, a build shows the form **disabled**, with a notice that applications aren't
open online, and `/privacy/` says the site collects nothing typed into it. No build can show a
success message for an application that went nowhere.

### Lead capture

The form posts `multipart/form-data` with `Accept: application/json` to the endpoint and treats
any 2xx as success. Fields: `name`, `email`, `company`, `role`, `website`, `engineering_team_size`,
`customization_requests`, `pilot_interest`, and the spam trap `_gotcha` (bots fill it; the script
drops those submissions without sending). Without JavaScript the browser validates and posts the
same form directly, so the service's own redirect/thank-you page applies. Choose a service that
accepts this shape, has its own spam filtering and forwards to a monitored inbox.

### Analytics

None. Add analytics only with an explicit decision, an updated `/privacy/` and CSP, and only for
conversion events (early-access click, confirmed submission), never form contents.

## Deployment (owner only)

Target: Cloudflare Workers static assets, assets only (no Worker script, no SSR adapter).
`wrangler.jsonc` was checked against Cloudflare's static-assets docs on 2026-12-03 and has not
been deployed:

- `html_handling: auto-trailing-slash` serves `dist/product/index.html` at `/product/`, the
  canonical URL every page and the sitemap use.
- `not_found_handling: 404-page` serves `dist/404.html` with a 404 status (Cloudflare's default
  is a bare 404).
- `public/_headers` (copied into `dist/`, not served itself) adds `frame-ancestors 'none'`,
  `nosniff`, referrer and permissions policies, HSTS, immutable caching for `/_astro/*`, and
  `X-Robots-Tag: noindex` on `*.workers.dev` preview URLs. The script/style CSP is a meta tag in
  each page (Astro `security.csp`, hashes only, no `unsafe-inline`).

Steps, once the owner approves:

1. Choose the form service, retention period, contact inbox and operating entity, and set the
   variables above in the production build environment.
2. Build with the production environment: `pnpm run build` in `apps/marketing`.
3. `pnpm run check:launch` must pass.
4. Deploy `dist/` with Wrangler from `apps/marketing` (`wrangler deploy`, using a pinned
   Wrangler and credentials from the deployment environment, never the repository).
5. Attach `eachform.io` (and a `www` redirect if wanted) and check HTTPS.
6. Send one real application end to end and confirm it reaches the monitored inbox. Check the
   live response headers (`curl -I https://eachform.io/` and `/_astro/…`) and a 404.
7. Run Lighthouse against the production URL and record settings and results here.

## Launch blockers

These are owner decisions; the site can't make them:

- [ ] Form service, its spam controls and the monitored destination inbox.
- [ ] Retention period for applications.
- [ ] Contact email for applicants and privacy requests.
- [ ] Operating legal entity, and an owner (or counsel) review of `/privacy/`. The generated copy
      is not legal advice.
- [ ] Hosting account, deployment approval, DNS for `eachform.io`.
- [ ] A real end-to-end submission test (step 6).

## Verification record

2026-12-06 (product showcase, shared design and dark mode), WSL2 Ubuntu, Node 26.14.0, Astro 7.4.14, Playwright 1.65.1
Chromium, axe-core 4.14.1. First recorded 2026-12-03 with pnpm 12.25.1 and TypeScript 6.0.3.

| Command                                                        | Result                             |
| -------------------------------------------------------------- | ---------------------------------- |
| `pnpm exec astro check`                                        | 0 errors, 0 warnings, 0 hints      |
| `pnpm exec astro build`                                        | 7 routes + sitemap, no warnings    |
| `pnpm exec oxlint --type-aware --deny-warnings apps/marketing` | clean                              |
| `pnpm run test:e2e`                                            | 60 passed                          |
| `node scripts/check-launch.ts` (no production env)             | fails with 9 blockers, as intended |

Browser tests cover: every route's status, single h1, unique title and description, canonical,
robots, Open Graph image and CSP; every internal link and fragment; the 404 page and status;
robots.txt and the sitemap; no horizontal overflow at 1440, 820 and 390 px; the mobile menu
without JavaScript; reduced motion; all three demo scenarios (keyboard tabs, editing, filters,
the issue board's granted moves and tiles, recording inspections and the declined rule,
simulated live and review publishes and reset, phone stacking);
the demo and code examples without JavaScript; the form's closed, invalid, failed, successful
and spam-trap states; the theme switch (system, pinned, kept across pages, hidden without
JavaScript), the dark screenshot swap and every product screenshot loading with a description;
and axe (WCAG 2.0–2.2 A/AA plus best practices) on every page at desktop and mobile widths, in
light and dark. Tests also fail on any console error, CSP violation or request to another
origin.

Page weight of the home page, gzip -9: HTML 18.6 KB, CSS 8.1 KB, demo JavaScript 78.2 KB
(React 65.4 KB, loaded only when the demo scrolls into view), Atkinson Hyperlegible Next latin
34.0 KB (Mono 17.8 KB, for code). Product screenshots 431 KB of WebP, all but the hero's 70 KB
loaded lazily. Other pages load no React.

Not yet done: Lighthouse lab runs (no Lighthouse in the toolchain; do it against the deployed
site), manual screen-reader and 200% zoom passes, and anything that needs a deployment. Automated
accessibility checks don't establish WCAG conformance.
