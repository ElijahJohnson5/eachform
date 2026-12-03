import { Form, Link } from '@inertiajs/react';

import { EmptyState, JsonView, PageHeader, Section } from '@/components/common.tsx';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { NativeSelect } from '@/components/ui/textarea';
import { AppLayout } from '@/layouts/app-layout.tsx';
import { formatTime } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import type { OrgContext } from '@/types/index.ts';

interface AuditEvent {
  id: string;
  application_id: string | null;
  environment_id: string | null;
  actor_type: string;
  actor_id: string;
  action: string;
  subject_type: string;
  subject_id: string;
  previous: unknown;
  current: unknown;
  reason: string | null;
  trace_id: string;
  created_at: string;
}

interface Props {
  org: OrgContext;
  filters: {
    app: string | null;
    environment: string | null;
    action: string | null;
    actor: string | null;
    trace: string | null;
  };
  scopes: { id: string; slug: string; environments: { id: string; name: string }[] }[];
  events: {
    data: AuditEvent[];
    current_page: number;
    next_page_url: string | null;
    prev_page_url: string | null;
  };
  actors: Record<string, string>;
}

export default function Index({ org, filters, scopes, events, actors }: Props) {
  const appName = (id: string | null) => scopes.find((scope) => scope.id === id)?.slug;
  const envName = (id: string | null) =>
    scopes.flatMap((scope) => scope.environments).find((environment) => environment.id === id)
      ?.name;
  const actorName = (event: AuditEvent) => {
    if (event.actor_type === 'system') return 'control plane';
    const [userId, credential] = event.actor_id.split(':');
    const name = actors[userId ?? ''] ?? event.actor_id;
    return credential === undefined ? name : `${name} (CLI token)`;
  };

  return (
    <AppLayout org={org} title="Audit log" crumbs={[{ label: 'Audit log' }]}>
      <PageHeader
        title="Audit log"
        description="Every state change: who, what, where, before and after, why, and the trace id. Payloads and secrets are never recorded."
      />
      <Section title="Filter">
        <Form
          action={routes.audit(org.slug)}
          method="get"
          className="flex flex-wrap items-end gap-3"
        >
          <div className="grid gap-1.5">
            <Label htmlFor="audit-app">Application</Label>
            <NativeSelect
              id="audit-app"
              name="app"
              defaultValue={filters.app ?? ''}
              className="w-40"
            >
              <option value="">All</option>
              {scopes.map((scope) => (
                <option key={scope.id} value={scope.slug}>
                  {scope.slug}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="audit-env">Environment</Label>
            <Input
              id="audit-env"
              name="environment"
              defaultValue={filters.environment ?? ''}
              className="w-36"
              placeholder="needs an app"
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="audit-action">Action starts with</Label>
            <Input
              id="audit-action"
              name="action"
              defaultValue={filters.action ?? ''}
              className="w-44"
              placeholder="installation."
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="audit-actor">Actor id</Label>
            <Input
              id="audit-actor"
              name="actor"
              defaultValue={filters.actor ?? ''}
              className="w-28"
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="audit-trace">Trace id</Label>
            <Input
              id="audit-trace"
              name="trace"
              defaultValue={filters.trace ?? ''}
              className="w-72 font-mono"
            />
          </div>
          <Button type="submit">Apply</Button>
          <Button asChild variant="ghost">
            <Link href={routes.audit(org.slug)}>Clear</Link>
          </Button>
        </Form>
      </Section>
      <Section title={`Page ${events.current_page}`}>
        {events.data.length === 0 ? (
          <EmptyState title="No events match" />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Actor</TableHead>
                <TableHead>Action</TableHead>
                <TableHead>Scope</TableHead>
                <TableHead>Change</TableHead>
                <TableHead>Reason</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {events.data.map((event) => (
                <TableRow key={event.id} className="align-top">
                  <TableCell className="text-xs whitespace-nowrap">
                    {formatTime(event.created_at)}
                  </TableCell>
                  <TableCell className="text-xs">{actorName(event)}</TableCell>
                  <TableCell>
                    <Badge variant="outline">{event.action}</Badge>
                    <span
                      className="block font-mono text-[10px] text-muted-foreground"
                      title="Trace id"
                    >
                      {event.trace_id}
                    </span>
                  </TableCell>
                  <TableCell className="text-xs">
                    {[appName(event.application_id), envName(event.environment_id)]
                      .filter(Boolean)
                      .join(' / ') || org.name}
                    <span className="block text-muted-foreground">{event.subject_type}</span>
                  </TableCell>
                  <TableCell className="max-w-md">
                    <details>
                      <summary className="cursor-pointer text-xs">before / after</summary>
                      <div className="mt-1 grid gap-1">
                        <JsonView value={event.previous} />
                        <JsonView value={event.current} />
                      </div>
                    </details>
                  </TableCell>
                  <TableCell className="max-w-48 text-xs">{event.reason ?? '—'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
        <nav aria-label="Pages" className="flex justify-between">
          {events.prev_page_url === null ? (
            <span />
          ) : (
            <Button asChild variant="outline" size="sm">
              <Link href={events.prev_page_url} preserveScroll>
                Newer
              </Link>
            </Button>
          )}
          {events.next_page_url !== null && (
            <Button asChild variant="outline" size="sm">
              <Link href={events.next_page_url} preserveScroll>
                Older
              </Link>
            </Button>
          )}
        </nav>
      </Section>
    </AppLayout>
  );
}
