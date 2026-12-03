# @adaptive/react

Host **frontend** SDK. `FeatureSlot` renders the feature panels installed for a slot through
your own components (ADR-0007). The browser only talks to your app's same-origin slot route; it
never sees runtime URLs or credentials.

```tsx
// adaptive-client.ts ('use client' module; create the client once, at module scope)
'use client';
import { createBrowserClient } from '@adaptive/react';
export const adaptiveClient = createBrowserClient(); // POST /api/adaptive/slots
```

```tsx
<AdaptiveProvider client={adaptiveClient} components={hostComponents}>
  <ExistingJobDetails job={job} />
  <FeatureSlot name="job.details.sidebar" context={{ jobId: job.id }} />
</AdaptiveProvider>
```

`AdaptiveProvider` and `FeatureSlot` are client components (`'use client'`), so Next.js App
Router server components can render them directly.

## Security notes

- **Slot context is a hint, not authorization.** The server SDK derives tenant and actor from the
  host session and must re-authorize every id in `context` (e.g. that the actor may read
  `jobId`). Never put secrets or trust decisions in it.
- Requests are `POST` with `credentials: 'same-origin'` and the `x-adaptive-request: 1` header,
  which the server SDK requires as a CSRF guard. `endpoint` must be a same-origin path.
- Every panel is validated in the browser before rendering (node types, closed props, enums,
  ≤ 200 nodes, depth ≤ 12, condition depth ≤ 4, ≤ 16 KiB, bind paths, string rules). Text is
  rendered as React text only. No HTML, URLs, styles or event handlers come from a tree.

## Host components

Override any of `Stack`, `Text`, `Badge`, `Alert`, `KeyValue` and `PanelFallback` through
`components`. Props are semantic (`tone`, `gap`, `items`, `title`, text `children`). Adapters
must render string props as text and should isolate direction (`dir="auto"` or `<bdi>`). The
defaults are unstyled semantic HTML with `adaptive-*` class names: alerts use `role="status"`
(`role="alert"` for `danger`), key-value rows a `<dl>`.

## Failure behaviour

- Loading: the `loading` prop (default nothing).
- No panel installed: nothing.
- Request fails or the response is malformed: nothing, and `onError({ kind: 'request_failed' })`.
- Invalid panel or tree: `PanelFallback` with the panel's `diagnosticId` (or nothing with
  `panelErrors="hide"`), and `onError({ kind: 'invalid_panel' })`.
- A panel throws while rendering: the same, through a per-panel error boundary
  (`render_failed`).

The host page and the slot's other panels keep working in every case. `onError` events carry
ids, codes and validation paths, never panel data or context values.
