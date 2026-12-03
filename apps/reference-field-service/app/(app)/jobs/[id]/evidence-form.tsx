'use client';

import { useActionState } from 'react';

import {
  approveJobAction,
  markChecklistCompleteAction,
  type EvidenceActionState,
} from './actions.ts';

const INITIAL: EvidenceActionState = {};

const ACTIONS = {
  checklist: { action: markChecklistCompleteAction, label: 'Mark checklist complete' },
  approval: { action: approveJobAction, label: 'Approve job' },
} as const;

/** One button that records a piece of inspection evidence through a server action. */
export function EvidenceForm({ jobId, kind }: { jobId: string; kind: keyof typeof ACTIONS }) {
  const { action, label } = ACTIONS[kind];
  const [state, formAction, pending] = useActionState(action.bind(null, jobId), INITIAL);
  return (
    <form action={formAction} className="mt-2">
      <button
        type="submit"
        disabled={pending}
        className="rounded-md border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-60"
      >
        {pending ? 'Saving…' : label}
      </button>
      {state.error !== undefined && (
        <p role="alert" className="mt-1 text-sm text-red-700">
          {state.error}
        </p>
      )}
    </form>
  );
}
