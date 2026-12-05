import { cn } from 'cn';
import { ChevronRightIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import { StateDot } from '@/components/common.tsx';
import type { Tone } from '@/components/common.tsx';
import { INSTALL_STATES, STUDIO_STATES } from '@/lib/vocabulary.ts';
import type { InstallState, StudioState } from '@/types/index.ts';

const PILL: Record<Tone, string> = {
  ok: 'bg-synced-soft text-synced',
  warn: 'bg-drift-soft text-drift',
  bad: 'bg-halted-soft text-halted',
  idle: 'bg-dormant-soft text-dormant',
  busy: 'bg-seal-soft text-seal-ink',
};

/** A status word on its tone: the same words Studio shows the tenant. */
export function StatusPill({
  tone,
  children,
  className,
}: {
  tone: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex w-fit shrink-0 items-center gap-1.5 rounded-full py-0.5 pr-2.5 pl-2 text-xs leading-5 font-semibold whitespace-nowrap',
        PILL[tone],
        className,
      )}
    >
      <StateDot tone={tone} className={tone === 'busy' ? 'motion-safe:animate-pulse' : undefined} />
      {children}
    </span>
  );
}

export function StudioStatePill({ state }: { state: StudioState }) {
  const { label, tone } = STUDIO_STATES[state];
  return <StatusPill tone={tone}>{label}</StatusPill>;
}

export function InstallStatePill({ state }: { state: InstallState }) {
  const { label, tone } = INSTALL_STATES[state];
  return <StatusPill tone={tone}>{label}</StatusPill>;
}

/**
 * Digests, generations, bindings and lineage, folded away under one consistent disclosure. They
 * are what the control plane checks; people need them only to debug or to compare with the CLI.
 */
export function TechnicalDetails({
  children,
  label = 'Technical details',
  className,
}: {
  children: ReactNode;
  label?: string;
  className?: string;
}) {
  return (
    <details className={cn('group min-w-0 text-sm', className)}>
      <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-md py-1 pr-2 text-graphite select-none hover:text-ink focus-visible:ring-3 focus-visible:ring-seal/35 focus-visible:outline-none [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon
          aria-hidden
          className="size-3.5 transition-transform group-open:rotate-90 motion-reduce:transition-none"
        />
        {label}
      </summary>
      <div className="mt-2 grid min-w-0 gap-3 rounded-md border border-dashed border-rule-strong bg-sunken/60 p-3.5">
        {children}
      </div>
    </details>
  );
}
