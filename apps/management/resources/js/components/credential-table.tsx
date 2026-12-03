import { Form } from '@inertiajs/react';

import { EmptyState } from '@/components/common.tsx';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { formatTime } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type { Credential } from '@/types/index.ts';

function status(credential: Credential): {
  label: string;
  variant: 'success' | 'secondary' | 'warning';
} {
  if (credential.revoked_at !== null) return { label: 'revoked', variant: 'secondary' };
  if (credential.expires_at !== null && new Date(credential.expires_at) < new Date()) {
    return { label: 'expired', variant: 'warning' };
  }
  return { label: 'active', variant: 'success' };
}

/** Credentials by prefix, scopes, expiry and last use; never their secrets. */
export function CredentialTable({
  org,
  credentials,
  canRevoke,
  owners,
}: {
  org: string;
  credentials: Credential[];
  canRevoke: (credential: Credential) => boolean;
  owners?: Record<string, string>;
}) {
  if (credentials.length === 0) return <EmptyState title="No credentials yet" />;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Prefix</TableHead>
          {owners !== undefined && <TableHead>Owner</TableHead>}
          <TableHead>Scopes</TableHead>
          <TableHead>Expires</TableHead>
          <TableHead>Last used</TableHead>
          <TableHead>Status</TableHead>
          <TableHead />
        </TableRow>
      </TableHeader>
      <TableBody>
        {credentials.map((credential) => {
          const state = status(credential);
          return (
            <TableRow key={credential.id}>
              <TableCell className="font-medium">{credential.name}</TableCell>
              <TableCell className="font-mono text-xs">{credential.prefix}…</TableCell>
              {owners !== undefined && (
                <TableCell>
                  {credential.user_id === null ? '—' : (owners[String(credential.user_id)] ?? '—')}
                </TableCell>
              )}
              <TableCell>
                <div className="flex flex-wrap gap-1">
                  {credential.scopes.map((scope) => (
                    <Badge key={scope} variant="outline">
                      {scope}
                    </Badge>
                  ))}
                </div>
              </TableCell>
              <TableCell className="text-xs">
                {credential.expires_at === null ? 'never' : formatTime(credential.expires_at)}
              </TableCell>
              <TableCell className="text-xs">{formatTime(credential.last_used_at)}</TableCell>
              <TableCell>
                <Badge variant={state.variant}>{state.label}</Badge>
              </TableCell>
              <TableCell className="text-right">
                {state.label !== 'revoked' && canRevoke(credential) && (
                  <Form
                    action={routes.credential(org, credential.id)}
                    method="delete"
                    onBefore={() =>
                      window.confirm(
                        `Revoke ${credential.name} (${credential.prefix}…)? Anything using it stops working.`,
                      )
                    }
                  >
                    {({ processing }) => (
                      <Button type="submit" size="xs" variant="destructive" disabled={processing}>
                        Revoke
                      </Button>
                    )}
                  </Form>
                )}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
