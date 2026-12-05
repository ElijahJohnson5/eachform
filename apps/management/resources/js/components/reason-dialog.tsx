import { Form } from '@inertiajs/react';
import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { FieldError } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

/** A confirmed, audited action that needs a reason (disable, rollback, refusing a request). */
export function ReasonDialog({
  trigger,
  title,
  description,
  action,
  submitLabel,
  destructive = false,
  reasonLabel = 'Reason (recorded in the audit log)',
}: {
  trigger: ReactNode;
  title: string;
  description: ReactNode;
  action: string;
  submitLabel: string;
  destructive?: boolean;
  /** Who reads the reason. */
  reasonLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <Form action={action} method="post" onSuccess={() => setOpen(false)} className="grid gap-3">
          {({ errors, processing }) => (
            <>
              <div className="grid gap-1.5">
                <Label htmlFor={`${id}-reason`}>{reasonLabel}</Label>
                <Textarea
                  id={`${id}-reason`}
                  name="reason"
                  required
                  maxLength={1000}
                  aria-invalid={errors['reason'] !== undefined}
                />
                <FieldError message={errors['reason']} />
              </div>
              <DialogFooter>
                <DialogClose asChild>
                  <Button type="button" variant="outline">
                    Cancel
                  </Button>
                </DialogClose>
                <Button
                  type="submit"
                  variant={destructive ? 'destructive' : 'default'}
                  disabled={processing}
                >
                  {submitLabel}
                </Button>
              </DialogFooter>
            </>
          )}
        </Form>
      </DialogContent>
    </Dialog>
  );
}
