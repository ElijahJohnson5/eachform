'use client';

import { useActionState } from 'react';

import { verifyPhotoAction, type EvidenceActionState } from './actions.ts';

const INITIAL: EvidenceActionState = {};

/** "Verify photo" next to an unverified photo (shown to supervisors and admins only). */
export function VerifyPhotoForm({ jobId, photoId }: { jobId: string; photoId: string }) {
  const [state, formAction, pending] = useActionState(
    verifyPhotoAction.bind(null, jobId, photoId),
    INITIAL,
  );
  return (
    <form action={formAction} className="flex flex-col items-end">
      <button
        type="submit"
        disabled={pending}
        className="rounded-md border border-slate-300 px-3 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-60"
      >
        {pending ? 'Saving…' : 'Verify photo'}
      </button>
      {state.error !== undefined && (
        <p role="alert" className="mt-1 text-xs text-red-700">
          {state.error}
        </p>
      )}
    </form>
  );
}
