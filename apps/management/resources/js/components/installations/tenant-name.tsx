import { Form, Link } from '@inertiajs/react';
import { useEffect, useId, useRef, useState } from 'react';

import { FieldError } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { ExternalTenant } from '@/types/index.ts';

/**
 * A tenant's name where the page lists it. Without one (the host sends none) the host's id
 * stands in, with a gentle way to name it; publishers and owners rename it in place.
 */
export function TenantName({
  tenant,
  action,
  canRename,
}: {
  tenant: ExternalTenant;
  /** `PUT …/tenants/{tenant}/name`. */
  action: string;
  canRename: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const id = useId();
  const named = tenant.name !== null;
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);

  if (editing) {
    return (
      <Form
        action={action}
        method="put"
        options={{ preserveScroll: true }}
        onSuccess={() => setEditing(false)}
        className="grid gap-2"
      >
        {({ errors, processing }) => (
          <>
            <label htmlFor={`${id}-name`} className="text-xs text-graphite">
              Name for {tenant.external_id}
            </label>
            <Input
              id={`${id}-name`}
              name="name"
              defaultValue={tenant.name ?? ''}
              maxLength={255}
              required
              ref={input}
              autoComplete="off"
              placeholder="Northwind Plumbing"
              aria-invalid={errors['name'] !== undefined}
              onKeyDown={(event) => {
                if (event.key === 'Escape') setEditing(false);
              }}
            />
            <FieldError message={errors['name']} />
            <span className="flex gap-1.5">
              <Button type="submit" size="xs" disabled={processing}>
                Save name
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => setEditing(false)}>
                Cancel
              </Button>
            </span>
          </>
        )}
      </Form>
    );
  }

  return (
    <span className="grid justify-items-start gap-0.5">
      <span className={named ? 'font-semibold' : 'font-mono font-semibold tracking-[-0.02em]'}>
        {tenant.name ?? tenant.external_id}
      </span>
      {named && <span className="text-xs text-graphite">{tenant.external_id} in your app</span>}
      {canRename ? (
        <button
          type="button"
          onClick={() => setEditing(true)}
          className="rounded-sm text-xs text-graphite underline decoration-rule-strong decoration-dashed underline-offset-4 hover:text-ink hover:decoration-ink focus-visible:ring-3 focus-visible:ring-seal/35 focus-visible:outline-none"
        >
          {named ? 'Rename' : 'Name this tenant'}
        </button>
      ) : (
        !named && <span className="text-xs text-graphite">Your app sends no name for it.</span>
      )}
    </span>
  );
}

/** Where only the host's id names a tenant: a quiet way to the place that names it. */
export function NameThisTenant({ href }: { href: string }) {
  return (
    <Link
      href={href}
      className="text-xs whitespace-nowrap text-graphite underline decoration-rule-strong decoration-dashed underline-offset-4 hover:text-ink hover:decoration-ink"
    >
      Name this tenant
    </Link>
  );
}
