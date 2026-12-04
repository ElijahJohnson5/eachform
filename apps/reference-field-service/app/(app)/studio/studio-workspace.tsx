'use client';

import { EACHFORM_REQUEST_HEADER } from '@eachform/react';
import type { StudioCapabilities, StudioDraft } from '@eachform/server/studio';
import { useEffect, useState } from 'react';

const ROOT = '/api/eachform/studio';
const MESSAGES: Readonly<Record<string, string>> = {
  studio_author_required: 'Your current FieldOps session needs administrator access.',
  studio_not_enabled: 'Your organization has not been enabled for Studio.',
  studio_not_configured: 'Ask your application administrator to connect Eachform Studio.',
  not_found: 'The draft is unavailable in your organization.',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

async function request<T>(
  path: string,
  method: 'GET' | 'POST',
  read: (value: unknown) => T | undefined,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(`${ROOT}/${path}`, {
    method,
    credentials: 'same-origin',
    headers: { [EACHFORM_REQUEST_HEADER]: '1' },
    ...(signal ? { signal } : {}),
  });
  const body: unknown = await response.json().catch(() => undefined);
  const result = response.ok ? read(body) : undefined;
  if (result === undefined) {
    const code = isRecord(body) && typeof body['code'] === 'string' ? body['code'] : '';
    throw new Error(MESSAGES[code] ?? 'Studio could not complete the request. Try again.');
  }
  return result;
}

function loadConnection(
  signal: AbortSignal,
  onConnected: (connection: StudioCapabilities) => void,
  onProblem: (message: string) => void,
): void {
  void request('capabilities', 'GET', readCapabilities, signal).then(
    onConnected,
    (error: unknown) => {
      if (!signal.aborted) {
        onProblem(error instanceof Error ? error.message : 'Studio is unavailable.');
      }
    },
  );
}

export function StudioWorkspace() {
  const [connection, setConnection] = useState<StudioCapabilities | null>(null);
  const [draft, setDraft] = useState<StudioDraft | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    loadConnection(controller.signal, setConnection, setProblem);
    return () => controller.abort();
  }, []);

  async function saveDraft() {
    setSaving(true);
    setProblem(null);
    try {
      const saved = await request('drafts', 'POST', readDraft);
      const loaded = await request(`drafts/${saved.draftId}`, 'GET', readDraft);
      setDraft(loaded);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'Studio is unavailable.');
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
              loadConnection(new AbortController().signal, setConnection, setProblem);
            }}
          >
            Retry connection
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
    </>
  );
}
