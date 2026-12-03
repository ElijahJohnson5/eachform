# @adaptive/react

Host **frontend** SDK. `FeatureSlot` renders the feature panels installed for a slot through
your own components (ADR-0007). The browser only talks to your app's same-origin slot route; it
never sees runtime URLs or credentials.

```tsx
// app/jobs/[id]/page.tsx: a Next.js server component, no wrapper of your own needed
import { AdaptiveSlot } from '@adaptive/react';

import { hostComponents } from '@/ui/adaptive-components'; // a 'use client' module

<AdaptiveSlot name="job.details.sidebar" context={{ jobId: job.id }} components={hostComponents} />;
```

`AdaptiveSlot` is `AdaptiveProvider` plus one `FeatureSlot`, as a client component whose props a
server component can pass: `name`, `context`, `endpoint` (default `/api/adaptive/slots`),
`panelErrors`, `loading`, and `components` exported from a `'use client'` module (functions
cannot cross the server/client boundary any other way; `formatValue` and `onError` likewise only
from client modules). It creates its browser client itself, once per endpoint.

For several slots on one page, use the provider once; it also takes `endpoint` instead of a
client:

```tsx
<AdaptiveProvider components={hostComponents}>
  <ExistingJobDetails job={job} />
  <FeatureSlot name="job.details.sidebar" context={{ jobId: job.id }} />
</AdaptiveProvider>
```

`AdaptiveProvider`, `AdaptiveSlot` and `FeatureSlot` are client components (`'use client'`). A
custom client (`createBrowserClient({ fetch })` for instrumentation) can still be passed as
`client` from a client module; create it once, at module scope.

## Security notes

- **Slot context is a hint, not authorization.** The server SDK derives tenant and actor from the
  host session and must re-authorize every id in `context` (e.g. that the actor may read
  `jobId`). Never put secrets or trust decisions in it.
- Requests are `POST` with `credentials: 'same-origin'` and the `x-adaptive-request: 1` header,
  which the server SDK requires as a CSRF guard. `endpoint` must be a same-origin path.
- Every panel is validated in the browser before rendering, and text is rendered as React text
  only. No HTML, URLs, styles or event handlers come from a tree (see Protocol conformance).

## Protocol conformance

The SDK consumes two canonical documents, `slot-response` and the `ui-tree`s inside it
(`protocol/README.md`, "UI trees"). Their types are type-only imports from `@adaptive/protocol`:
its runtime entry point carries Ajv (which compiles validators with `new Function`) and hashing
code, so nothing from it is bundled. The limits and patterns the browser needs are copies in
`src/protocol.ts`, pinned to `protocol/schemas`, `documents.json` and the semantic `MAX_*`
constants by `protocol.test.ts`.

The hand-written validator (`src/validate.ts`) accepts exactly what the protocol's schema and
semantic stages accept:

- **`slot-response`**: at most 1 MiB and JSON depth 64 before parsing; closed envelope; at most
  16 panels; (feature, panelId) unique.
- **Panel**: closed; `feature` and `panelId` kebab-case, at most 64 characters; `diagnosticId`
  32 lower-case hex; `data` keys equal the tree's declared keys, each value a JSON object.
- **`ui-tree`**: closed objects and enums; `protocol: 1`; `data` required (may be `{}`), at most
  8 lowerCamelCase keys, each a call to a primitive-named resource whose `input` has at most 32
  fields holding literals or `slot.*` bindings; at most 200 nodes, node depth 12, condition depth
  4 and 16 KiB canonical; `stack.children` and `keyValue.items` at most 50; `all`/`any` take 1 to
  16 conditions; `gt`/`lt` bounds are number literals; bind paths at most 256 characters, and
  every `data.<key>` binding names a declared key.

Strings shown to people (literals, `alert.body` and `alert.title`, which are plain strings rather
than expressions, and key-value labels) follow the protocol `message` rules: at most 500 code
points, no controls, line separators, bidi overrides or invisible format characters, no lone
surrogates. The 16 KiB tree limit is measured as `JSON.stringify` bytes, which equals the RFC 8785
canonical size for parsed JSON (checked in the tests).

`conformance.test.ts` runs every fixture in `protocol/fixtures/{valid,invalid}/{ui-tree,slot-response}`
through the browser path (slot responses through `createBrowserClient` with a stub `fetch`, then
`validatePanel` per panel) and requires every valid one to be accepted and every invalid one
rejected. There are no exclusions: the `limits`-stage fixtures are also caught by checks the
browser runs (node depth, canonical size, the response depth limit). Two protocol rules the
browser does not apply, because it never sees the input they concern: the standalone `ui-tree`
pre-parse limits (16 KiB raw, JSON depth 32; trees arrive embedded in a slot response), and
duplicate member names, which `JSON.parse` silently merges (the server SDK emits
`JSON.stringify` output, which cannot contain them).

**Phase 2 draft (tentative).** Forms, fields, lists, buttons and `record` data sources follow
`docs/plans/phase2-shared-contracts.md` §3, §4 and §6 until P2-P publishes the canonical schemas.
Their types, limits and patterns live in one module, `src/draft.ts`; at merge they become
type-only re-exports from `@adaptive/protocol` plus pinned copies in `protocol.ts`. Until then
`draft-fixtures/{valid,invalid}/{ui-tree,slot-response,submit-request}` holds the cases, and
`conformance.test.ts` runs them through the same browser path as the shared fixtures (the
canonical fixtures, once in `protocol/fixtures`, are picked up unchanged). Submit request
documents run the other way round: the browser must emit every valid one and never an invalid
one (`SUBMIT_DOCUMENTS` names the document directories to check).

`bundle.test.ts` bundles the client entry with esbuild (React external) and fails if it imports
any runtime package but React or contains `node:`, Ajv, `new Function`, `eval(`, `innerHTML`,
the signing module or the runtime's signature headers. The entry is about 42 KB minified (14 KB
gzip) with the form runtime, up from 19 KB (7 KB gzip) in Phase 1.

## Forms, lists and action buttons

The Phase 2 catalog adds:

| Node       | Renders as (default adapter)                                                       |
| ---------- | ---------------------------------------------------------------------------------- |
| `form`     | `Form` (`<form noValidate>`), its children, a `SubmitStatus` and a submit `Button` |
| `checkbox` | `Checkbox` (`<input type="checkbox">` with `<label for>`)                          |
| `input`    | `Input` (`<input type="text">` or `type="number"`, `maxLength`/`min`/`max`)        |
| `select`   | `Select` (`<select>` with an empty "Select…" choice and the tree's options)        |
| `list`     | `List` and one `ListItem` per element (`<ul>`/`<li>`), at most 100 items           |
| `button`   | `Button` (`<button type="button">`), `ConfirmDialog` if it has `confirm`, a status |

Binding scopes: `item.*` is allowed only inside a list's `item` node (the innermost list's
element), never in a list's own `items` binding or in action input. `form.*` is allowed only in a
form's `thenAction.input`; the server evaluates it, the browser never renders it. Fields live
only in forms and never in list items; forms do not nest and are not in lists; buttons are
action triggers outside forms. A `record` data source binds the stored record (an object) or
`null` when there is none.

**Form state.** Field values are controlled React state, initialised from each field's `value`
expression (usually `data.<record>.<field>`) and reset whenever the panel's data changes. Before
sending, the browser checks them against the field constraints (number syntax and `min`/`max`,
`maxLength` or 500 characters, select values among the options) for quick feedback only; the
server validates again against the form and the collection schema. Empty number inputs and
unselected selects are left out of `values`.

**Submitting** posts the draft §4 body to `/api/adaptive/submit` (`submitEndpoint` on
`createBrowserClient`; same-origin path, `credentials: 'same-origin'`, the CSRF header):
`slot`, `slotContext`, `feature`, `panelId`, `formId`, `values`, `expectedVersion` (the
top-level `version` of the bound record, read from the `record` source with the same collection
and id as `saveRecord`; `null` when there is none) and an `idempotencyKey`: 128 bits from
`crypto.getRandomValues` as 32 lower-case hex, fresh for every submit attempt. The client
retries a network failure or a 502/503/504 once, after 300 ms, with the **same** body and key;
nothing else reuses a key. A button posts `{ slot, slotContext, feature, panelId, action,
trigger, idempotencyKey }`, where `trigger` is the button's JSON pointer in the tree (a **P2-U
proposal**: the draft does not define the button request yet). No identity, tree or action input
is ever sent.

| Outcome                       | What the user sees                                                                                                           |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| In flight                     | Fields disabled, submit button `aria-disabled`, form `aria-busy`, "Saving…"; further submits are ignored                     |
| 200                           | The refreshed panel from the response replaces the panel (validated, same feature and panel id); "Saved."                    |
| 409                           | "Changed elsewhere" alert with Reload; values kept. Reload shows the current record from the 409 body, or refetches the slot |
| 422 / problem details         | `errors[].field` (or `pointer: "/values/<field>"`) on the fields, `detail` (or `title`) as the form error                    |
| Network failure (after retry) | "Could not reach the server" alert; values kept; `onError({ kind: 'submit_failed' })`                                        |
| Invalid refreshed panel       | The slot is fetched again; `onError({ kind: 'invalid_panel' })`                                                              |

Problem-details text is shown only if it passes the protocol `message` rules, and always as text.

**Accessibility.** Every control has a `<label for>`; errors set `aria-invalid` and
`aria-describedby` on the control. Failures are `role="alert"`, progress and success
`role="status"`, and the form is `aria-describedby` its status. After a failed check or a 422
with field errors, focus moves to the first invalid field in tree order; after any other
outcome it returns to where it was (pending buttons stay focusable through `aria-disabled`).
Enter in a text field submits (native implicit submission). The confirmation is an inline,
non-modal `alertdialog` labelled by its question, with focus on Cancel and Escape to cancel;
focus returns to the button. `forms-a11y.test.tsx` checks all of this with user-event.

## Rendering rules

Expressions and conditions follow the renderer rules in `protocol/README.md`:

- **Bindings** read own members only (`constructor` is just missing), never array indices; a
  missing member or a non-object on the way gives `null`.
- **`eq`/`ne`** are strict: same type and value, no coercion; objects and arrays are never equal
  to anything.
- **`gt`/`lt`** are false unless the left value is a number. **`truthy`** is false only for
  `null`, `false`, `0` and `""` (objects and arrays are truthy).
- **Display** (`defaultFormatValue`): strings as they are, numbers and booleans in RFC 8785 text
  form (`1500`, `0.5`, `1e+21`, `true`, `false`), and `null`, objects and arrays as nothing. A
  key-value row with no value keeps its label and shows an empty value. Alert text is rendered as
  it is.

Pass `formatValue` to `AdaptiveProvider` to override display, e.g. for locale-aware numbers or a
placeholder in key-value rows. It receives the value (objects and arrays as `null`) and where it
is shown (`'text'`, `'badge'` or `'keyValue'`), and must return a plain string.

## Host components

Override any of `Stack`, `Text`, `Badge`, `Alert`, `KeyValue`, `PanelFallback` and `Panel` through
`components`. `Panel` wraps each panel of a slot (and a panel's fallback) with `{ feature?,
panelId?, children }`, e.g. in the host's card; the default adds no element. Props are semantic
(`tone`, `gap`, `items`, `title`, text `children`). Adapters
must render string props as text and should isolate direction (`dir="auto"` or `<bdi>`). The
defaults are unstyled semantic HTML with `adaptive-*` class names: alerts use `role="status"`
(`role="alert"` for `danger`), key-value rows a `<dl>`.

Phase 2 adds `Form`, `Checkbox`, `Input`, `Select`, `List`, `ListItem`, `Button`,
`ConfirmDialog` and `SubmitStatus` (types `FormProps`, `CheckboxProps`, ... exported from the
package). Fields get `{ id, name, label, disabled, required, error?, errorId }` plus `checked` or
`value`, `onChange` and their constraints (`inputType`, `maxLength`, `min`, `max`, `options`,
`placeholder`); `required` is `false` until the protocol gains a per-field flag (the server
enforces required properties with a 422). Put each `id` on the focusable element: the SDK moves
focus by id. Render `error` with `id={errorId}` and reference it from `aria-describedby`. `Form`
must call `onSubmit` and prevent the native submit; `Button` must ignore presses while
`pending` (the SDK does too).

## Failure behaviour

- Loading: the `loading` prop (default nothing).
- No panel installed: nothing.
- Request fails or the response is malformed (including more than 16 panels or two panels with
  the same feature and panel id): nothing, and `onError({ kind: 'request_failed' })`.
- Invalid panel or tree: `PanelFallback` with the panel's `diagnosticId` (or nothing with
  `panelErrors="hide"`), and `onError({ kind: 'invalid_panel' })`.
- A panel throws while rendering: the same, through a per-panel error boundary
  (`render_failed`).
- A submission gets no usable answer: the form or button shows the failure, and
  `onError({ kind: 'submit_failed' })`. A failed reload keeps the panels already shown.

The host page and the slot's other panels keep working in every case. `onError` events carry
ids, codes and validation paths, never panel data, context or form values.

## Development

`tsconfig.json` is a solution over `tsconfig.lib.json` (library code: DOM globals only, emits
`dist`) and `tsconfig.test.json` (tests: adds Node types for `node:fs` and esbuild, emits
declarations only). Library code that touches a Node API fails to type-check. Tests run in the
`react-sdk` vitest project (jsdom); `bundle.test.ts` alone opts into the node environment
because esbuild's JS API does not start under jsdom.
