import { cn } from 'cn';
import * as React from 'react';

/** Shared look of text inputs, textareas and selects. */
export const fieldClass =
  'w-full min-w-0 rounded-md border border-rule-strong bg-surface text-sm text-ink transition-colors outline-none placeholder:text-graphite/70 hover:border-graphite/50 focus-visible:border-seal focus-visible:ring-3 focus-visible:ring-seal/20 disabled:cursor-not-allowed disabled:bg-sunken disabled:opacity-60 aria-invalid:border-halted aria-invalid:ring-3 aria-invalid:ring-halted/15';

function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        fieldClass,
        'h-8 px-2.5 py-1 file:mr-2 file:inline-flex file:h-6 file:border-0 file:bg-transparent file:text-sm file:font-medium file:text-ink',
        className,
      )}
      {...props}
    />
  );
}

export { Input };
