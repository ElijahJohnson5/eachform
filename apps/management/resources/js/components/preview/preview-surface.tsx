import { EachformProvider, FeatureSlot } from '@eachform/react';
import type { EachformBrowserClient, EachformErrorEvent, JsonObject } from '@eachform/react';
import { useEffect, useMemo, useRef } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';

/**
 * Plain styles for the renderer's default semantic-HTML components, scoped to the preview's
 * shadow root (the management app's Tailwind styles do not reach in, and these do not leak out).
 */
export const PREVIEW_STYLES = `
:host { all: initial; display: block; font: 14px/1.5 system-ui, sans-serif; color: #1c1917; }
.eachform-stack { display: flex; flex-direction: column; gap: 8px; }
.eachform-stack--none { gap: 0; } .eachform-stack--md { gap: 12px; } .eachform-stack--lg { gap: 16px; }
.eachform-text { margin: 0; } .eachform-text--strong { font-weight: 600; } .eachform-text--muted { color: #78716c; }
.eachform-badge { display: inline-block; width: fit-content; border-radius: 999px; padding: 1px 8px; font-size: 12px; background: #f5f5f4; }
.eachform-badge--success { background: #dcfce7; color: #166534; } .eachform-badge--warning { background: #fef3c7; color: #92400e; }
.eachform-badge--danger { background: #fee2e2; color: #991b1b; } .eachform-badge--info { background: #dbeafe; color: #1e40af; }
.eachform-alert { border: 1px solid #e7e5e4; border-radius: 8px; padding: 8px 12px; }
.eachform-alert--warning { border-color: #fcd34d; background: #fffbeb; } .eachform-alert--danger { border-color: #fca5a5; background: #fef2f2; }
.eachform-alert--success { border-color: #86efac; background: #f0fdf4; } .eachform-alert--info { border-color: #93c5fd; background: #eff6ff; }
.eachform-alert__title { margin: 0; font-weight: 600; } .eachform-alert__body { margin: 0; }
.eachform-key-value { display: grid; grid-template-columns: auto 1fr; gap: 2px 12px; margin: 0; }
.eachform-key-value__item { display: contents; } .eachform-key-value dt { color: #78716c; } .eachform-key-value dd { margin: 0; }
.eachform-form { display: flex; flex-direction: column; gap: 8px; border-top: 1px solid #e7e5e4; padding-top: 8px; }
.eachform-field { display: flex; flex-direction: column; gap: 2px; } .eachform-field--checkbox { flex-direction: row; align-items: center; gap: 6px; }
.eachform-field input[type=text], .eachform-field input[type=number], .eachform-field select { border: 1px solid #d6d3d1; border-radius: 6px; padding: 4px 8px; font: inherit; }
.eachform-field__error { color: #b91c1c; margin: 0; font-size: 12px; }
.eachform-button { width: fit-content; border: 1px solid #d6d3d1; border-radius: 6px; padding: 4px 12px; background: #fafaf9; font: inherit; cursor: pointer; }
.eachform-button--submit { background: #1c1917; color: #fafaf9; border-color: #1c1917; }
.eachform-list { margin: 0; padding-left: 16px; } .eachform-panel-fallback { color: #b91c1c; }
.eachform-submit-status { font-size: 12px; color: #57534e; margin: 0; }
`;

export interface PreviewSurfaceProps {
  /** The simulated client; a new one makes the slot fetch (and render) again. */
  readonly client: EachformBrowserClient;
  readonly slot: string;
  readonly slotContext: JsonObject;
  readonly onError: (event: EachformErrorEvent) => void;
}

/**
 * Renders `children` in their own React root inside a shadow root.
 *
 * The boundary: feature content is a declarative UI tree, so it cannot run code; the shared
 * renderer only produces semantic HTML from it. Rendering it in a separate root keeps its
 * React tree, context and error boundaries apart from the management app (no Inertia router,
 * page props or app context reach it), the shadow root keeps styles apart both ways, and the
 * only client it gets is a simulated one, which has no endpoint and never calls `fetch`, so
 * nothing in the preview can reach the management API or a host with the session cookie.
 */
export function IsolatedSurface({ children }: { children: ReactNode }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<Root | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return undefined;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = PREVIEW_STYLES;
    const container = document.createElement('div');
    container.setAttribute('data-preview-root', '');
    shadow.replaceChildren(style, container);
    const root = createRoot(container);
    rootRef.current = root;
    return () => {
      rootRef.current = null;
      // Unmount after the current render pass; React warns on a synchronous unmount here.
      queueMicrotask(() => root.unmount());
    };
  }, []);

  // Runs after the effect above on mount too, so the first render happens here.
  useEffect(() => {
    rootRef.current?.render(children);
  }, [children]);

  return (
    <div
      ref={hostRef}
      data-testid="preview-host"
      className="rounded-md border border-rule-strong bg-white p-4 text-[#161b2e] shadow-sm"
    />
  );
}

/** A slot's preview panels, rendered in an {@link IsolatedSurface}. */
export function PreviewSurface({ client, slot, slotContext, onError }: PreviewSurfaceProps) {
  const content = useMemo(
    () => (
      <EachformProvider client={client} onError={onError}>
        <FeatureSlot
          name={slot}
          context={slotContext}
          loading={<p className="eachform-text eachform-text--muted">Loading preview…</p>}
        />
      </EachformProvider>
    ),
    [client, slot, slotContext, onError],
  );
  return <IsolatedSurface>{content}</IsolatedSurface>;
}
