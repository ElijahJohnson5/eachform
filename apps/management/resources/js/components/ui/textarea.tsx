import { cn } from 'cn';
import * as React from 'react';

import { fieldClass } from '@/components/ui/input';

function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(fieldClass, 'flex min-h-16 px-2.5 py-2', className)}
      {...props}
    />
  );
}

/** A native `<select>` styled like the inputs (keyboard and screen-reader behaviour for free). */
function NativeSelect({ className, ...props }: React.ComponentProps<'select'>) {
  return (
    <select
      data-slot="native-select"
      className={cn(fieldClass, 'h-8 cursor-pointer px-2', className)}
      {...props}
    />
  );
}

export { NativeSelect, Textarea };
