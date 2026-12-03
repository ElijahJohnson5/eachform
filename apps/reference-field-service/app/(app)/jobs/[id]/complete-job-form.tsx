'use client';

import { useActionState } from 'react';

import { completeJobAction, type CompleteJobState } from './actions.ts';

const INITIAL: CompleteJobState = {};

export function CompleteJobForm({ jobId }: { jobId: string }) {
  const [state, formAction, pending] = useActionState(completeJobAction.bind(null, jobId), INITIAL);
  return (
    <form action={formAction} className="flex flex-col items-end gap-2">
      <button
        type="submit"
        disabled={pending}
        className="rounded-md bg-emerald-700 px-4 py-2 font-medium text-white hover:bg-emerald-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-700 disabled:opacity-60"
      >
        {pending ? 'Completing…' : 'Complete job'}
      </button>
      {state.error !== undefined && (
        <div role="alert" className="max-w-sm text-right text-sm text-red-700">
          <p>{state.error}</p>
          {state.reasons !== undefined && state.reasons.length > 0 && (
            <ul className="mt-1 list-inside list-disc">
              {state.reasons.map((reason) => (
                <li key={reason}>{reason}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </form>
  );
}
