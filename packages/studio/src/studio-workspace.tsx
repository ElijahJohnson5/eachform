'use client';

import type { HostComponents } from '@eachform/react';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';

import { StudioAuthoring } from './studio-authoring.tsx';
import { StudioConfigContext } from './studio-config.tsx';
import { StudioPublishing } from './studio-publishing.tsx';
import { CONTEXT_CHANGED, StudioRequestError, isRecord, studioRequest } from './studio-request.ts';
import type { StudioInstance } from './studio-request.ts';

export type { StudioInstance } from './studio-request.ts';

/** What the relay's `capabilities` operation answers. */
interface StudioCapabilities {
  readonly appId: string;
  readonly environmentId: string;
  readonly tenantId: string;
  readonly actorId: string;
  readonly contractDigest: string | null;
}

/** A saved fixture draft (the M1 sample draft). */
interface StudioDraft {
  readonly featureId: string;
  readonly draftId: string;
  readonly slug: string;
  readonly revision: number;
  readonly sourceDigest: string;
}

function readCapabilities(value: unknown): StudioCapabilities | undefined {
  if (!isRecord(value)) return undefined;
  const { appId, environmentId, tenantId, actorId, contractDigest } = value;
  return typeof appId === 'string' &&
    typeof environmentId === 'string' &&
    typeof tenantId === 'string' &&
    typeof actorId === 'string' &&
    (contractDigest === null || typeof contractDigest === 'string')
    ? { appId, environmentId, tenantId, actorId, contractDigest }
    : undefined;
}

function readDraft(value: unknown): StudioDraft | undefined {
  if (!isRecord(value)) return undefined;
  const { featureId, draftId, slug, revision, sourceDigest } = value;
  return typeof featureId === 'string' &&
    typeof draftId === 'string' &&
    typeof slug === 'string' &&
    typeof revision === 'number' &&
    typeof sourceDigest === 'string'
    ? { featureId, draftId, slug, revision, sourceDigest }
    : undefined;
}

function loadConnection(
  instance: StudioInstance,
  signal: AbortSignal,
  onConnected: (connection: StudioCapabilities) => void,
  onProblem: (error: unknown) => void,
): void {
  void studioRequest(instance, 'capabilities', 'GET', readCapabilities, { signal }).then(
    onConnected,
    (error: unknown) => {
      if (!signal.aborted) onProblem(error);
    },
  );
}

const NO_FEATURES: readonly string[] = [];
const NO_COMPONENTS: Partial<HostComponents> = {};

export interface StudioWorkspaceProps {
  /** The host's same-origin Studio route. */
  readonly endpoint?: string;
  /** The relay binding the host rendered for this page (`studioInstanceFor`). */
  readonly instance: { readonly header: string; readonly value: string };
  /** The features this server can draft changes to (ADR-0023); empty when not configured. */
  readonly authoring?: readonly string[];
  /** The provider's product name. */
  readonly provider: string;
  /** Plural role names by role id. */
  readonly roles?: Readonly<Record<string, string>>;
  /** The host's components for feature previews. */
  readonly components?: Partial<HostComponents>;
}

export function StudioWorkspace({
  endpoint = '/api/eachform/studio',
  instance: binding,
  authoring = NO_FEATURES,
  provider,
  roles,
  components = NO_COMPONENTS,
}: StudioWorkspaceProps): ReactNode {
  const instance = useMemo(
    () => ({ endpoint, header: binding.header, value: binding.value }),
    [endpoint, binding.header, binding.value],
  );
  const config = useMemo(
    () => ({ provider, components, ...(roles ? { roles } : {}) }),
    [provider, components, roles],
  );
  return (
    <StudioConfigContext value={config}>
      <Workspace instance={instance} authoring={authoring} />
    </StudioConfigContext>
  );
}

function Workspace({
  instance,
  authoring,
}: {
  readonly instance: StudioInstance;
  readonly authoring: readonly string[];
}) {
  const [connection, setConnection] = useState<StudioCapabilities | null>(null);
  const [draft, setDraft] = useState<StudioDraft | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);
  const [saving, setSaving] = useState(false);
  const [published, setPublished] = useState(0);

  const fail = useCallback((error: unknown): void => {
    if (error instanceof StudioRequestError && error.code === CONTEXT_CHANGED) {
      // Nothing from the previous organization stays on screen or in state.
      setConnection(null);
      setDraft(null);
      setChanged(true);
    }
    setProblem(error instanceof Error ? error.message : 'Studio is unavailable.');
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadConnection(instance, controller.signal, setConnection, fail);
    return () => controller.abort();
  }, [instance, fail]);

  async function saveDraft() {
    setSaving(true);
    setProblem(null);
    try {
      const saved = await studioRequest(instance, 'drafts', 'POST', readDraft);
      const loaded = await studioRequest(instance, `drafts/${saved.draftId}`, 'GET', readDraft);
      setDraft(loaded);
    } catch (error) {
      fail(error);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="rounded-lg border border-slate-200 bg-white p-5">
        <h2 className="font-semibold">Workspace connection</h2>
        <output className="mt-2 block text-sm text-slate-600">
          {connection
            ? connection.contractDigest
              ? 'Connected to the active application contract.'
              : 'Connected. This environment has no active application contract.'
            : problem
              ? 'Studio is unavailable for this workspace.'
              : 'Checking your connection…'}
        </output>
        {!connection && problem ? (
          <button
            type="button"
            className="mt-3 text-sm font-medium text-blue-800 underline"
            onClick={() => {
              setProblem(null);
              if (changed) {
                // A fresh page for the session's current organization (or user), whichever it
                // is now: it may be the one this page was rendered for again.
                window.location.reload();
              } else {
                loadConnection(instance, new AbortController().signal, setConnection, fail);
              }
            }}
          >
            {changed ? 'Reload Studio' : 'Retry connection'}
          </button>
        ) : null}
      </div>

      {problem ? (
        <p role="alert" className="text-sm text-red-800">
          {problem}
        </p>
      ) : null}

      {connection ? (
        <div className="rounded-lg border border-slate-200 bg-white p-5">
          <h2 className="font-semibold">Sample feature draft</h2>
          <p className="mt-2 text-sm text-slate-600">
            Save the example to this organization to check draft access.
          </p>
          <button
            type="button"
            className="mt-4 rounded-md bg-blue-800 px-3 py-2 text-sm font-medium text-white disabled:opacity-60"
            disabled={saving}
            onClick={() => void saveDraft()}
          >
            {saving ? 'Saving…' : 'Save sample draft'}
          </button>
          {draft ? (
            <output className="mt-3 block text-sm text-emerald-800">
              Saved and verified revision {draft.revision}.
            </output>
          ) : null}
        </div>
      ) : null}

      {connection && authoring.length > 0 ? (
        <StudioAuthoring
          instance={instance}
          features={authoring}
          onContextChanged={fail}
          onPublicationChanged={() => setPublished((count) => count + 1)}
        />
      ) : null}

      {connection ? (
        <StudioPublishing
          // A draft's request was made in the authoring panel: load the publication state again.
          key={published}
          instance={instance}
          onContextChanged={fail}
        />
      ) : null}
    </>
  );
}
