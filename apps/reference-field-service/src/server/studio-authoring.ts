import 'server-only';
import { adapterFromEnv, createAuthoringEngine } from '@eachform/authoring';
import type { StudioAuthoring } from '@eachform/server/studio';

import { eachform } from './eachform.ts';

// Studio conversational drafts (ADR-0023, ADR-0029). Off unless EACHFORM_AUTHORING_MODEL names an
// adapter: `scripted` (EACHFORM_AUTHORING_SCRIPT), `anthropic` (ANTHROPIC_API_KEY) or `openai`
// (OPENAI_API_KEY). The engine sees FieldOps' catalog and contract; the control plane supplies
// each conversation's base plan (the provider's offer, or a Studio-published draft) and synthetic
// preview fixtures. It never sees records, sessions or tokens. Studio drafts any feature the
// organization has installed, and new features of its own (the control plane refuses the rest).

export function studioAuthoring(): StudioAuthoring | undefined {
  try {
    const adapter = adapterFromEnv(process.env);
    if (!adapter) return undefined;
    const mode = process.env['EACHFORM_AUTHORING_MODE'];
    return createAuthoringEngine({
      catalog: eachform.exportCatalog().catalog,
      contract: eachform.exportContract().bundle,
      adapter,
      ...(mode === 'single-shot' ? { mode } : {}),
    });
  } catch (error) {
    // A misconfiguration turns authoring off (fail closed); the message names variables, never values.
    console.error(`Studio authoring is off: ${error instanceof Error ? error.message : 'error'}`);
    return undefined;
  }
}
