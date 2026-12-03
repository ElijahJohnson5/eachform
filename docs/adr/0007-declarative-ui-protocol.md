# ADR-0007: Declarative UI protocol rendered through host component mappings

- **Status:** tentative
- **Date:** 2026-12-02
- **Spec refs:** §2, §3 (UI row), §4.3, §5.5, §11, §14, §15

## Context

Features must look native in the host app (§2). They are written by AI or by implementation
staff, and we treat them as untrusted (§11). Running feature-supplied JavaScript, HTML or CSS in
the host page would give that code the user's session, the DOM, network access and the chance to
exfiltrate data. Sandboxed iframes isolate better, but they look out of place, make theming hard,
and break accessibility and layout. The spec rules out arbitrary DOM access and scripts in v0 (§2,
§5.5).

## Decision

1. A feature's UI is **data**: a typed component tree (UI AST) in canonical JSON, shipped inside
   the immutable feature artifact.
2. The tree may only use a **small semantic component catalog**: stack, grid, text, badge,
   alert, button, form, input, checkbox, select, list/table, key-value, and an approved
   attachment-reference control (§5.5). The host declares its catalog and version in the contract
   bundle (§4.5).
3. The host renders the tree with `@adaptive/react`, which maps every catalog component to **the
   host's own components and theme tokens**. The SDK ships default mappings. The host can override
   each one.
4. The expression subset allows literals, **restricted binding paths** into slot context and
   resource results, simple conditions, and repetition with limits. Interactions are **approved
   action triggers** that name an allowlisted action id. The AST cannot contain `eval`, HTML, CSS,
   inline JS, iframes, URLs to fetch, or references to the parent DOM, cookies or session.
5. **Validated twice.** The runtime/server validates node count, depth, bindings, props, output
   size and action references when it resolves a slot. The renderer validates them again before
   rendering. Anything invalid renders nothing inside an error boundary and returns a diagnostic
   id. The host page keeps working.
6. Data and actions go **through the host**. The browser client talks only to a same-origin host
   route using the host session. The host resolves tenant and actor, checks installation and
   grants, and calls its own allowlisted handlers. Slot context from the browser is a hint, not an
   authorization credential (§4.3).
7. If no feature is installed for a slot, the slot renders nothing.

## Alternatives considered

- **Feature-supplied React/JS bundles** (module federation, eval'd components). Maximum
  flexibility, but the code gets full page access. That breaks §2 and §11. The MVP excludes
  "arbitrary JS/React" (§14).
- **Sandboxed iframes with postMessage.** Better isolation than inline JS, but the result is
  visually separate from the host, theming and focus management are awkward, and an iframe
  running arbitrary code still has network access unless CSP locks it down. Can be revisited for
  rich widgets later.
- **Server-rendered HTML fragments.** Still arbitrary markup. Sanitizing it is fragile, and it
  does not use host components.
- **Web Components from features.** Same problem as JS bundles: arbitrary script in the page.

## Consequences

- No feature can run script in the browser, so XSS from feature content is limited to renderer
  bugs. The renderer is security-critical and needs hostile-input tests.
- Features can only express what the catalog and bindings allow. Requests that need richer UI
  are reported as unsupported or wait for a new catalog component.
- Host developers have to provide or accept component mappings. That counts toward the
  integration budget (§4.4).
- The same validator runs in Rust and TS, so it is built from the shared protocol schemas and
  fixtures (`protocol/`, ADR-0005 pending), like the other wire formats.
- Catalog changes are contract changes and go through the compatibility checks (§10).

## Verification

| Claim                                                                                                                    | Confirmed or refuted by                                          | Status  |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ------- |
| UI AST schema and limits are identical in Rust and TS                                                                    | Phase 2 UI validator with shared fixtures in `protocol/fixtures` | planned |
| Hostile trees (script-like props, `javascript:` URLs, deep/huge trees, unknown components, unbound actions) are rejected | Phase 2 renderer and validator hostile-input tests               | planned |
| Feature panel looks native next to host UI                                                                               | Phase 2 visual comparison of reference app and custom panel      | planned |
| Keyboard and accessibility basics work                                                                                   | Phase 2 accessibility tests (§15 Product)                        | planned |
| Missing feature renders nothing; invalid tree shows error boundary with id; host page usable                             | Phase 1/2 `@adaptive/react` tests                                | planned |
| Browser cannot obtain runtime/admin credentials                                                                          | Phase 1 SDK test: no server secrets in client bundle (§15 SDK)   | planned |

Phase 0 does not verify any of this. The ADR records the constraint the Phase 2 renderer must
meet.
