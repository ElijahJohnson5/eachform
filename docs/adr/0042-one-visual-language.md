# ADR-0042: One visual language for Eachform's own surfaces

- **Status:** tentative (marketing site moved onto it; Studio's defaults not yet aligned)
- **Date:** 2026-12-06
- **Spec refs:** ADR-0019 (static marketing site), ADR-0028 (Studio package and placement)

## Context

Eachform had three looks:

- the marketing site: forest green and sage on warm off-white, Geist, its own mark;
- the Console: cool paper and navy ink, violet "seal" for what is signed, status hues for runtime
  state, Atkinson Hyperlegible, a different mark;
- Studio: cool neutrals close to the Console's, a blue accent, a yellow marker for drafts, the
  system font, every choice a host-overridable `--ef-*` custom property.

The site was starting to show real product screenshots, which made the mismatch obvious: a green
site framing a navy-and-violet product. It also had no dark mode, while the Console and Studio
both do.

## Decision

The Console's design is Eachform's design. Eachform's own surfaces use its tokens, type, mark and
status pills, in light and dark:

- the marketing site copies the Console's palette (paper, surface, sunken, ink, graphite, rules,
  seal, synced, drift, halted, dormant, code) into `apps/marketing/src/styles/global.css`, in both
  themes, with the same `.light` / `.dark` / `prefers-color-scheme` mechanism;
- Atkinson Hyperlegible Next and Mono replace Geist (dropped from the catalog);
- the mark is the Console's `BrandMark`: a host block with a feature fitted into its corner;
- colour has one meaning: ink is the host app and the primary action, violet is Eachform (links,
  focus, what it checks and signs), marker yellow is what a customer built (Studio's draft colour).

Studio is not restyled. It renders inside each provider's app and should look like that app; its
defaults stay a neutral, host-overridable set.

## Alternatives considered

- **A shared token package** consumed by the site and the Console. It would stop drift, but it
  ties the static site (ADR-0019: independent of the product stack) to the management build, and
  the Console's tokens live in its Tailwind entry file. Copying about 25 values with a pointer to
  the source is cheaper today; revisit if a third Eachform surface appears.
- **Keep the site's green and restyle the Console.** The Console's choices are functional
  (legibility of digests, violet reserved for signed things); the site's were brand-only.
- **Rebrand Studio's defaults to violet.** Studio's accent should be the host's; an Eachform
  colour inside FieldOps would read as a foreign widget.

## Consequences

- A token change in the Console should be copied to the site, in both themes.
- Studio's draft yellow and the Console's dashed-violet "their own pages" in review sketches still
  mark the same thing two ways; aligning those is a Console follow-up.
- The site loads Atkinson Hyperlegible (34 KB latin) instead of Geist (29 KB).

## Verification

`mise run marketing:e2e` runs axe (WCAG 2.0–2.2 A/AA) on every page at desktop and mobile widths
in light and dark, and tests the theme switch. 60 passed on 2026-12-06.
