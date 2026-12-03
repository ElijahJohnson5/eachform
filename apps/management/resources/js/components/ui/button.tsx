import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from 'cn';
import { Slot } from 'radix-ui';
import * as React from 'react';

const buttonVariants = cva(
  "inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border font-medium whitespace-nowrap transition-colors outline-none select-none focus-visible:ring-3 focus-visible:ring-seal/35 disabled:pointer-events-none disabled:opacity-45 aria-invalid:border-halted [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        /** The page's main action, in ink. */
        default: 'border-ink bg-ink text-surface hover:bg-ink/85',
        /** Signing actions (approve): indelible violet, because the result is bound to a digest. */
        seal: 'border-seal bg-seal text-white hover:bg-seal-ink dark:text-paper dark:hover:bg-seal-ink',
        outline:
          'border-rule-strong bg-surface text-ink hover:border-graphite/60 hover:bg-sunken aria-expanded:bg-sunken',
        secondary: 'border-transparent bg-sunken text-ink hover:bg-rule',
        ghost: 'border-transparent text-ink hover:bg-sunken aria-expanded:bg-sunken',
        destructive:
          'border-halted/35 bg-halted-soft text-halted hover:border-halted/60 hover:bg-halted-soft/70',
        link: 'border-transparent px-0 text-ink underline decoration-rule-strong underline-offset-4 hover:decoration-ink',
      },
      size: {
        default: 'h-8 px-3 text-sm',
        xs: "h-6 gap-1 rounded-sm px-2 text-xs [&_svg:not([class*='size-'])]:size-3",
        sm: "h-7 px-2.5 text-[0.8rem] [&_svg:not([class*='size-'])]:size-3.5",
        lg: 'h-10 px-4 text-[0.95rem]',
        icon: 'size-8',
        'icon-xs': "size-6 rounded-sm [&_svg:not([class*='size-'])]:size-3",
        'icon-sm': 'size-7',
        'icon-lg': 'size-10',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

function Button({
  className,
  variant = 'default',
  size = 'default',
  asChild = false,
  ...props
}: React.ComponentProps<'button'> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot.Root : 'button';

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
