import { Form } from '@inertiajs/react';
import { ShieldCheckIcon } from 'lucide-react';
import { useState } from 'react';

import { CopyButton, FieldError, HexGroups } from '@/components/common.tsx';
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
import { digestHex } from '@/lib/format.ts';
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
  size = 'sm',
}: {
  org: string;
  app: string;
  target: ApprovalTarget;
  size?: 'sm' | 'default';
}) {
  const [open, setOpen] = useState(false);
  const hex = digestHex(target.digest);
  const algorithm = target.digest.slice(0, target.digest.length - hex.length);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size={size} variant="seal">
          <ShieldCheckIcon /> Approve
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            Approve <span className="font-mono">{target.feature}</span> {target.version}
          </DialogTitle>
          <DialogDescription>
            Your approval signs exactly this artifact, identified by its digest. Nothing is
            installed until someone installs it for a tenant.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 text-sm">
          <div className="grid gap-1.5 rounded-lg border border-seal/30 bg-seal-soft p-4">
            <div className="flex items-center justify-between">
              <p className="text-xs font-semibold text-seal-ink">Artifact digest</p>
              <CopyButton value={target.digest} label="Copy digest" />
            </div>
            <code
              data-testid="approval-digest"
              className="font-mono text-[0.95rem] leading-relaxed break-all text-seal-ink"
            >
              <span className="opacity-60">{algorithm}</span>
              <HexGroups hex={hex} />
            </code>
          </div>
          <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-[10rem_1fr]">
            <NameList
              label="Requested permissions"
              hint="Grants are chosen per tenant at install."
              names={target.permissions}
            />
            <NameList label="Storage collections" names={target.collections} />
            <NameList label="Guarded hooks" names={target.hooks} />
          </dl>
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
                <Button type="submit" variant="seal" disabled={processing}>
                  <ShieldCheckIcon />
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

function NameList({
  label,
  hint,
  names,
}: {
  label: string;
  hint?: string;
  names: readonly string[];
}) {
  return (
    <>
      <dt className="text-graphite">
        {label}
        {hint !== undefined && <span className="block text-xs">{hint}</span>}
      </dt>
      <dd>
        {names.length === 0 ? (
          <span className="text-graphite">None</span>
        ) : (
          <ul className="flex flex-wrap gap-1">
            {names.map((name) => (
              <li key={name}>
                <code className="rounded-sm border border-rule bg-sunken px-1.5 py-px text-[0.8rem]">
                  {name}
                </code>
              </li>
            ))}
          </ul>
        )}
      </dd>
    </>
  );
}
