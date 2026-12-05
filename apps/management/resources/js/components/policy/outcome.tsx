import { cn } from 'cn';

import { StatusPill } from '@/components/status.tsx';
import { OUTCOMES } from '@/lib/policy.ts';
import type { Outcome } from '@/lib/policy.ts';

const CHOSEN: Record<Outcome, string> = {
  permit: 'has-checked:bg-synced-soft has-checked:text-synced has-checked:border-synced/40',
  review: 'has-checked:bg-drift-soft has-checked:text-drift has-checked:border-drift/40',
  deny: 'has-checked:bg-halted-soft has-checked:text-halted has-checked:border-halted/40',
};

const ALL_OUTCOMES: readonly Outcome[] = ['permit', 'review', 'deny'];

/** An outcome as the words a provider reads: "Published automatically", "Needs your review". */
export function OutcomePill({ outcome }: { outcome: Outcome }) {
  const { label, tone } = OUTCOMES[outcome];
  return <StatusPill tone={tone}>{label}</StatusPill>;
}

/**
 * Three choices for what happens to a matching change, as a native radio group (arrow keys move
 * between them; screen readers announce the full outcome). Read-only members see the pill.
 */
export function OutcomeControl({
  name,
  label,
  value,
  onChange,
  disabled = false,
  allowed = ALL_OUTCOMES,
}: {
  name: string;
  label: string;
  value: Outcome;
  onChange: (next: Outcome) => void;
  disabled?: boolean;
  allowed?: readonly Outcome[];
}) {
  if (disabled) return <OutcomePill outcome={value} />;
  return (
    <fieldset className="inline-flex w-fit shrink-0 rounded-md border border-rule-strong bg-sunken p-0.5">
      <legend className="sr-only">{label}</legend>
      {allowed.map((outcome) => (
        <label
          key={outcome}
          className={cn(
            'relative cursor-pointer rounded-[3px] border border-transparent px-2.5 py-1 text-xs font-semibold text-graphite transition-colors select-none hover:text-ink has-focus-visible:ring-3 has-focus-visible:ring-seal/35',
            CHOSEN[outcome],
          )}
        >
          <input
            type="radio"
            name={name}
            value={outcome}
            checked={value === outcome}
            onChange={() => onChange(outcome)}
            className="sr-only"
          />
          <span aria-hidden>{OUTCOMES[outcome].verb}</span>
          <span className="sr-only">{OUTCOMES[outcome].label}</span>
        </label>
      ))}
    </fieldset>
  );
}
