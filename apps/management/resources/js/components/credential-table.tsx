import { Form } from '@inertiajs/react';

import { EmptyState, RelativeTime, StateLabel } from '@/components/common.tsx';
import type { Tone } from '@/components/common.tsx';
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

function status(credential: Credential): { label: string; tone: Tone } {
  if (credential.revoked_at !== null) return { label: 'revoked', tone: 'idle' };
  if (credential.expires_at !== null && new Date(credential.expires_at) < new Date()) {
    return { label: 'expired', tone: 'warn' };
  }
  return { label: 'active', tone: 'ok' };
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
            <TableRow
              key={credential.id}
              className={credential.revoked_at === null ? undefined : 'opacity-60'}
            >
              <TableCell>
                <span className="block font-semibold">{credential.name}</span>
                <code className="text-xs text-graphite">{credential.prefix}…</code>
              </TableCell>
              {owners !== undefined && (
                <TableCell>
                  {credential.user_id === null ? '—' : (owners[String(credential.user_id)] ?? '—')}
                </TableCell>
              )}
              <TableCell>
                <div className="flex flex-wrap gap-1">
                  {credential.scopes.map((scope) => (
                    <Badge key={scope} variant="outline" className="font-mono text-[0.72rem]">
                      {scope}
                    </Badge>
                  ))}
                </div>
              </TableCell>
              <TableCell className="text-sm whitespace-nowrap">
                {credential.expires_at === null ? (
                  'never'
                ) : (
                  <span title={formatTime(credential.expires_at)}>
                    <RelativeTime value={credential.expires_at} />
                  </span>
                )}
              </TableCell>
              <TableCell className="text-sm">
                {credential.last_used_at === null ? (
                  <span className="text-graphite">never</span>
                ) : (
                  <RelativeTime value={credential.last_used_at} />
                )}
              </TableCell>
              <TableCell>
                <StateLabel tone={state.tone}>{state.label}</StateLabel>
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
