import { Form } from '@inertiajs/react';
import { ShieldCheckIcon } from 'lucide-react';
import { useState } from 'react';

import { FieldError } from '@/components/common.tsx';
import { Badge } from '@/components/ui/badge';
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
import { routes } from '@/lib/routes.ts';

export interface ApprovalTarget {
  readonly buildRunId: string;
  readonly digest: string;
  readonly version: string;
  readonly feature: string;
  readonly permissions: readonly string[];
  readonly collections: readonly string[];
  readonly hooks: readonly string[];
}

/**
 * Approval of one artifact (publishers). The dialog shows the exact digest being signed and
 * what the artifact asks for; the form posts that digest, and the server approves only if it is
 * the build's artifact (`releases::approve`), so the approval is bound to what was shown.
 */
export function ApprovalDialog({
  org,
  app,
  target,
}: {
  org: string;
  app: string;
  target: ApprovalTarget;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm">
          <ShieldCheckIcon /> Approve
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            Approve {target.feature} {target.version}
          </DialogTitle>
          <DialogDescription>
            Approval signs exactly this artifact. Installing it still needs an explicit install per
            tenant.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 text-sm">
          <div className="grid gap-1">
            <p className="text-xs font-medium text-muted-foreground">Artifact digest</p>
            <code
              data-testid="approval-digest"
              className="rounded-md bg-muted px-2 py-1 font-mono text-xs break-all"
            >
              {target.digest}
            </code>
          </div>
          <NameList
            label="Requested permissions (grants are chosen at install)"
            names={target.permissions}
          />
          <NameList label="Storage collections" names={target.collections} />
          <NameList label="Guarded hooks" names={target.hooks} />
        </div>
        <Form
          action={routes.approval(org, app, target.buildRunId)}
          method="post"
          onSuccess={() => setOpen(false)}
          className="grid gap-3"
        >
          {({ errors, processing }) => (
            <>
              <input type="hidden" name="artifact_digest" value={target.digest} />
              <FieldError message={errors['artifact_digest']} />
              <DialogFooter>
                <DialogClose asChild>
                  <Button type="button" variant="outline">
                    Cancel
                  </Button>
                </DialogClose>
                <Button type="submit" disabled={processing}>
                  {processing ? 'Signing…' : 'Approve this digest'}
                </Button>
              </DialogFooter>
            </>
          )}
        </Form>
      </DialogContent>
    </Dialog>
  );
}

function NameList({ label, names }: { label: string; names: readonly string[] }) {
  return (
    <div className="grid gap-1">
      <p className="text-xs font-medium text-muted-foreground">{label}</p>
      {names.length === 0 ? (
        <p className="text-muted-foreground">None</p>
      ) : (
        <ul className="flex flex-wrap gap-1">
          {names.map((name) => (
            <li key={name}>
              <Badge variant="outline">{name}</Badge>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
