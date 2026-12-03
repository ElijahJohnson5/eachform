import { AdaptiveProvider, FeatureSlot } from '@adaptive/react';
import type { AdaptiveBrowserClient, AdaptiveErrorEvent, JsonObject } from '@adaptive/react';
import { useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';

/**
 * Plain styles for the renderer's default semantic-HTML components, scoped to the preview's
 * shadow root (the management app's Tailwind styles do not reach in, and these do not leak out).
 */
const PREVIEW_STYLES = `
:host { all: initial; display: block; font: 14px/1.5 system-ui, sans-serif; color: #1c1917; }
.adaptive-stack { display: flex; flex-direction: column; gap: 8px; }
.adaptive-stack--none { gap: 0; } .adaptive-stack--md { gap: 12px; } .adaptive-stack--lg { gap: 16px; }
.adaptive-text { margin: 0; } .adaptive-text--strong { font-weight: 600; } .adaptive-text--muted { color: #78716c; }
.adaptive-badge { display: inline-block; width: fit-content; border-radius: 999px; padding: 1px 8px; font-size: 12px; background: #f5f5f4; }
.adaptive-badge--success { background: #dcfce7; color: #166534; } .adaptive-badge--warning { background: #fef3c7; color: #92400e; }
.adaptive-badge--danger { background: #fee2e2; color: #991b1b; } .adaptive-badge--info { background: #dbeafe; color: #1e40af; }
.adaptive-alert { border: 1px solid #e7e5e4; border-radius: 8px; padding: 8px 12px; }
.adaptive-alert--warning { border-color: #fcd34d; background: #fffbeb; } .adaptive-alert--danger { border-color: #fca5a5; background: #fef2f2; }
.adaptive-alert--success { border-color: #86efac; background: #f0fdf4; } .adaptive-alert--info { border-color: #93c5fd; background: #eff6ff; }
.adaptive-alert__title { margin: 0; font-weight: 600; } .adaptive-alert__body { margin: 0; }
.adaptive-key-value { display: grid; grid-template-columns: auto 1fr; gap: 2px 12px; margin: 0; }
.adaptive-key-value__item { display: contents; } .adaptive-key-value dt { color: #78716c; } .adaptive-key-value dd { margin: 0; }
.adaptive-form { display: flex; flex-direction: column; gap: 8px; border-top: 1px solid #e7e5e4; padding-top: 8px; }
.adaptive-field { display: flex; flex-direction: column; gap: 2px; } .adaptive-field--checkbox { flex-direction: row; align-items: center; gap: 6px; }
.adaptive-field input[type=text], .adaptive-field input[type=number], .adaptive-field select { border: 1px solid #d6d3d1; border-radius: 6px; padding: 4px 8px; font: inherit; }
.adaptive-field__error { color: #b91c1c; margin: 0; font-size: 12px; }
.adaptive-button { width: fit-content; border: 1px solid #d6d3d1; border-radius: 6px; padding: 4px 12px; background: #fafaf9; font: inherit; cursor: pointer; }
.adaptive-button--submit { background: #1c1917; color: #fafaf9; border-color: #1c1917; }
.adaptive-list { margin: 0; padding-left: 16px; } .adaptive-panel-fallback { color: #b91c1c; }
.adaptive-submit-status { font-size: 12px; color: #57534e; margin: 0; }
`;

export interface PreviewSurfaceProps {
  /** The simulated client; a new one makes the slot fetch (and render) again. */
  readonly client: AdaptiveBrowserClient;
  readonly slot: string;
  readonly slotContext: JsonObject;
  readonly onError: (event: AdaptiveErrorEvent) => void;
}

/**
 * Renders a slot's preview panels in their own React root inside a shadow root.
 *
 * The boundary: feature content is a declarative UI tree, so it cannot run code; the shared
 * renderer only produces semantic HTML from it. Rendering it in a separate root keeps its
 * React tree, context and error boundaries apart from the management app (no Inertia router,
 * page props or app context reach it), the shadow root keeps styles apart both ways, and the
 * only client it gets is the simulated one, which has no endpoint and never calls `fetch`, so
 * nothing in the preview can reach the management API or a host with the session cookie.
 */
export function PreviewSurface({ client, slot, slotContext, onError }: PreviewSurfaceProps) {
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

  useEffect(() => {
    rootRef.current?.render(
      <AdaptiveProvider client={client} onError={onError}>
        <FeatureSlot
          name={slot}
          context={slotContext}
          loading={<p className="adaptive-text adaptive-text--muted">Loading preview…</p>}
        />
      </AdaptiveProvider>,
    );
  }, [client, slot, slotContext, onError]);

  return (
    <div
      ref={hostRef}
      data-testid="preview-host"
      className="rounded-md border border-rule-strong bg-white p-4 text-[#161b2e] shadow-sm"
    />
  );
}
