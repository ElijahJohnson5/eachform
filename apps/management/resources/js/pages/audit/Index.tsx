import { Form, Link } from '@inertiajs/react';
import { ChevronRightIcon } from 'lucide-react';

import { EmptyState, JsonView, PageHeader, RelativeTime, Section } from '@/components/common.tsx';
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
import { formatTime, shortId } from '@/lib/format.ts';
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
    if (event.actor_type === 'credential')
      return `runtime or worker credential ${shortId(event.actor_id)}`;
    if (event.actor_type === 'operator') return `operator ${event.actor_id}`;
    if (event.actor_type === 'tenant_actor')
      return `Studio tenant admin ${shortId(event.actor_id)}`;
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
      <Form
        action={routes.audit(org.slug)}
        method="get"
        className="flex flex-wrap items-end gap-3 rounded-lg border border-rule bg-surface px-5 py-4"
      >
        <div className="grid gap-1.5">
          <Label htmlFor="audit-app">Application</Label>
          <NativeSelect id="audit-app" name="app" defaultValue={filters.app ?? ''} className="w-40">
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
        <Button type="submit">Filter</Button>
        <Button asChild variant="ghost">
          <Link href={routes.audit(org.slug)}>Clear</Link>
        </Button>
      </Form>
      <Section title="Events" description={`Newest first, page ${events.current_page}.`}>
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
                  <TableCell className="text-sm whitespace-nowrap">
                    <span title={formatTime(event.created_at)}>
                      <RelativeTime value={event.created_at} />
                    </span>
                    <span className="block text-xs text-graphite">
                      {formatTime(event.created_at)}
                    </span>
                  </TableCell>
                  <TableCell className="text-sm">{actorName(event)}</TableCell>
                  <TableCell>
                    <code className="text-[0.82rem] font-semibold">{event.action}</code>
                    <span
                      className="flex items-center gap-0.5 font-mono text-[0.7rem] text-graphite"
                      title="Trace id"
                    >
                      {event.trace_id}
                    </span>
                  </TableCell>
                  <TableCell className="text-sm">
                    {event.application_id === null && event.environment_id === null ? (
                      org.name
                    ) : (
                      <span className="font-mono">
                        {[appName(event.application_id), envName(event.environment_id)]
                          .filter(Boolean)
                          .join('/')}
                      </span>
                    )}
                    <span className="block text-xs text-graphite">{event.subject_type}</span>
                  </TableCell>
                  <TableCell className="max-w-md">
                    <details className="group">
                      <summary className="flex cursor-pointer list-none items-center gap-1 text-sm text-graphite hover:text-ink [&::-webkit-details-marker]:hidden">
                        <ChevronRightIcon
                          className="size-3.5 transition-transform group-open:rotate-90"
                          aria-hidden
                        />
                        Before and after
                      </summary>
                      <div className="mt-2 grid gap-1.5">
                        <p className="text-xs text-graphite">Before</p>
                        <JsonView value={event.previous} className="max-h-60 overflow-auto" />
                        <p className="text-xs text-graphite">After</p>
                        <JsonView value={event.current} className="max-h-60 overflow-auto" />
                      </div>
                    </details>
                  </TableCell>
                  <TableCell className="max-w-56 text-sm">
                    {event.reason ?? <span className="text-graphite">—</span>}
                  </TableCell>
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
