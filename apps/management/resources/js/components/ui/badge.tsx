import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from 'cn';
import * as React from 'react';

/**
 * A short state label. The tone names what the state means for an operator: success is in
 * sync / done, warning is drifting or waiting, destructive is halted or failed, info is moving,
 * secondary is dormant, seal is bound to a digest.
 */
const badgeVariants = cva(
  'inline-flex w-fit shrink-0 items-center gap-1 rounded-sm px-1.5 py-px text-xs leading-5 font-medium whitespace-nowrap [&>svg]:size-3',
  {
    variants: {
      variant: {
        default: 'bg-ink text-surface',
        secondary: 'bg-dormant-soft text-dormant',
        outline: 'text-ink ring-1 ring-rule-strong ring-inset',
        success: 'bg-synced-soft text-synced',
        warning: 'bg-drift-soft text-drift',
        destructive: 'bg-halted-soft text-halted',
        info: 'bg-seal-soft text-seal-ink',
        seal: 'bg-seal-soft text-seal-ink',
      },
    },
    defaultVariants: { variant: 'default' },
  },
);

function Badge({
  className,
  variant,
  ...props
}: React.ComponentProps<'span'> & VariantProps<typeof badgeVariants>) {
  return (
    <span data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />
  );
}

export { Badge, badgeVariants };
