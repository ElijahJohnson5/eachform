import { useForm } from '@inertiajs/react';
import { useId, useState } from 'react';
import type { FormEvent } from 'react';

import { Digest, FieldError } from '@/components/common.tsx';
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
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { formatTime } from '@/lib/format.ts';

export interface Installable {
  digest: string;
  version: string;
  permissions: string[];
  collections: string[];
  compatible: boolean;
  approvedAt: string | null;
}

/**
 * Installs (or moves) a feature for one tenant: an approved artifact, and the subset of its
 * requested permissions and collections to grant. Nothing is pre-granted on a first install.
 */
export function InstallDialog({
  action,
  tenant,
  feature,
  installable,
  current,
  label,
}: {
  action: string;
  tenant: string;
  feature: string;
  installable: Installable[];
  current?: { artifactDigest: string; grants: string[]; collections: string[] };
  label: string;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const initial =
    installable.find((artifact) => artifact.digest === current?.artifactDigest) ?? installable[0];
  const form = useForm({
    artifact_digest: initial?.digest ?? '',
    grants: current?.grants ?? ([] as string[]),
    collections: current?.collections ?? ([] as string[]),
    reason: '',
  });
  const selected = installable.find((artifact) => artifact.digest === form.data.artifact_digest);

  const toggle = (field: 'grants' | 'collections', name: string) => {
    const values = form.data[field];
    form.setData(
      field,
      values.includes(name) ? values.filter((value) => value !== name) : [...values, name],
    );
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    form.transform((data) => ({
      ...data,
      grants: data.grants.filter((grant) => selected?.permissions.includes(grant)),
      collections: data.collections.filter((collection) =>
        selected?.collections.includes(collection),
      ),
    }));
    form.put(action, { onSuccess: () => setOpen(false), preserveScroll: true });
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button
          size="xs"
          variant={current === undefined ? 'default' : 'outline'}
          disabled={installable.length === 0}
        >
          {label}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {current === undefined ? 'Install' : 'Change'} {feature} for {tenant}
          </DialogTitle>
          <DialogDescription>
            Publishes a new generation. Grants must be a subset of what the artifact requests.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="grid gap-4">
          <fieldset className="grid gap-1.5">
            <legend className="mb-1 text-sm font-semibold">Approved artifact</legend>
            {installable.map((artifact) => (
              <label
                key={artifact.digest}
                className="flex cursor-pointer items-start gap-3 rounded-md border border-rule px-3 py-2.5 text-sm has-checked:border-seal has-checked:bg-seal-soft/60 has-disabled:cursor-not-allowed has-disabled:opacity-70"
              >
                <input
                  type="radio"
                  name={`${id}-artifact`}
                  value={artifact.digest}
                  checked={form.data.artifact_digest === artifact.digest}
                  onChange={() => form.setData('artifact_digest', artifact.digest)}
                  disabled={!artifact.compatible}
                  className="mt-1 accent-seal"
                />
                <span className="grid gap-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <strong className="font-mono">{artifact.version}</strong>
                    <Digest value={artifact.digest} copy={false} />
                  </span>
                  <span className="text-xs text-graphite">
                    Approved {formatTime(artifact.approvedAt)}
                  </span>
                  {!artifact.compatible && (
                    <Badge variant="warning">incompatible with the active contract</Badge>
                  )}
                </span>
              </label>
            ))}
            <FieldError message={form.errors.artifact_digest} />
          </fieldset>
          {selected !== undefined && (
            <>
              <Choices
                legend="Grant permissions"
                names={selected.permissions}
                chosen={form.data.grants}
                onToggle={(name) => toggle('grants', name)}
              />
              <Choices
                legend="Grant storage collections"
                names={selected.collections}
                chosen={form.data.collections}
                onToggle={(name) => toggle('collections', name)}
              />
            </>
          )}
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-reason`}>Reason (optional, recorded in the audit log)</Label>
            <Textarea
              id={`${id}-reason`}
              value={form.data.reason}
              maxLength={1000}
              onChange={(event) => form.setData('reason', event.target.value)}
            />
            <FieldError
              message={form.errors.reason ?? form.errors.grants ?? form.errors.collections}
            />
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline">
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="submit"
              disabled={form.processing || selected === undefined || !selected.compatible}
            >
              {current === undefined ? 'Install' : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Choices({
  legend,
  names,
  chosen,
  onToggle,
}: {
  legend: string;
  names: string[];
  chosen: string[];
  onToggle: (name: string) => void;
}) {
  return (
    <fieldset className="grid gap-1.5">
      <legend className="mb-1 text-sm font-semibold">{legend}</legend>
      {names.length === 0 ? (
        <p className="text-sm text-graphite">The artifact requests none.</p>
      ) : (
        names.map((name) => (
          <label key={name} className="flex w-fit items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 accent-seal"
              checked={chosen.includes(name)}
              onChange={() => onToggle(name)}
            />
            <code>{name}</code>
          </label>
        ))
      )}
    </fieldset>
  );
}
