import { Form } from '@inertiajs/react';
import { useId, useState } from 'react';
import type { ReactNode } from 'react';

import { FieldError } from '@/components/common.tsx';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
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

/**
 * A confirmed, audited action that needs a reason (disable, rollback, refusing a request).
 * `binding` posts what the person looked at (the field and its value, captured when the dialog
 * opens); when the server answers that it moved, the dialog says so and offers only to look again.
 */
export function ReasonDialog({
  trigger,
  title,
  description,
  action,
  submitLabel,
  destructive = false,
  reasonLabel = 'Reason (recorded in the audit log)',
  binding,
}: {
  trigger: ReactNode;
  title: string;
  description: ReactNode;
  action: string;
  submitLabel: string;
  destructive?: boolean;
  /** Who reads the reason. */
  reasonLabel?: string;
  binding?: { field: string; value: string };
}) {
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(binding?.value);
  // What the dialog said when it opened: the page behind it may reload with what changed.
  const [said, setSaid] = useState<ReactNode>(description);
  const id = useId();
  const change = (next: boolean) => {
    if (next) {
      setSeen(binding?.value);
      setSaid(description);
    }
    setOpen(next);
  };
  return (
    <Dialog open={open} onOpenChange={change}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{binding === undefined ? description : said}</DialogDescription>
        </DialogHeader>
        <Form action={action} method="post" onSuccess={() => setOpen(false)} className="grid gap-3">
          {({ errors, processing }) => {
            const moved = binding === undefined ? undefined : errors[binding.field];
            if (moved !== undefined) {
              return (
                <>
                  <Alert variant="warning">
                    <AlertTitle>This changed since you opened the page</AlertTitle>
                    <AlertDescription>
                      <p>{moved}</p>
                      <p>Nothing was changed. Close this and look at what it runs now.</p>
                    </AlertDescription>
                  </Alert>
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button type="button">Review again</Button>
                    </DialogClose>
                  </DialogFooter>
                </>
              );
            }
            return (
              <>
                {binding !== undefined && (
                  <input type="hidden" name={binding.field} value={seen ?? binding.value} />
                )}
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
            );
          }}
        </Form>
      </DialogContent>
    </Dialog>
  );
}
