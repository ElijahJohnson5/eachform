import { cn } from 'cn';
import { CheckIcon, CopyIcon } from 'lucide-react';
import { useState } from 'react';
import type { ReactNode } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { shortDigest } from '@/lib/format.ts';
import type { BuildState, Evidence } from '@/types/index.ts';

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="grid gap-1">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description !== undefined && (
          <p className="text-sm text-muted-foreground">{description}</p>
        )}
      </div>
      {actions !== undefined && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Section({
  title,
  description,
  actions,
  children,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={cn('grid gap-3 rounded-xl bg-card p-4 ring-1 ring-foreground/10', className)}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid gap-0.5">
          <h2 className="text-base font-medium">{title}</h2>
          {description !== undefined && (
            <p className="text-sm text-muted-foreground">{description}</p>
          )}
        </div>
        {actions !== undefined && (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        )}
      </div>
      {children}
    </section>
  );
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="grid justify-items-center gap-1 rounded-lg border border-dashed p-6 text-center text-sm">
      <p className="font-medium">{title}</p>
      {children !== undefined && <div className="text-muted-foreground">{children}</div>}
    </div>
  );
}

export function CopyButton({ value, label = 'Copy' }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard?.writeText(value);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied' : label}
      onClick={() => void copy()}
    >
      {copied ? <CheckIcon /> : <CopyIcon />}
    </Button>
  );
}

/** A digest shortened for display, full in its title and copy button. */
export function Digest({
  value,
  full = false,
}: {
  value: string | null | undefined;
  full?: boolean;
}) {
  if (value === null || value === undefined)
    return <span className="text-muted-foreground">—</span>;
  return (
    <span className="inline-flex items-center gap-0.5 font-mono text-xs">
      <span title={value} className={full ? 'break-all' : undefined}>
        {full ? value : shortDigest(value)}
      </span>
      <CopyButton value={value} label="Copy digest" />
    </span>
  );
}

export function CodeBlock({ code, className }: { code: string; className?: string }) {
  return (
    <div className={cn('relative', className)}>
      <pre className="overflow-x-auto rounded-lg bg-muted p-3 pr-10 font-mono text-xs leading-relaxed">
        <code>{code}</code>
      </pre>
      <div className="absolute top-1.5 right-1.5">
        <CopyButton value={code} />
      </div>
    </div>
  );
}

export function FieldError({ message, id }: { message: string | undefined; id?: string }) {
  if (message === undefined || message === '') return null;
  return (
    <p id={id} role="alert" className="text-sm text-destructive">
      {message}
    </p>
  );
}

const BUILD_VARIANTS: Record<
  BuildState,
  'success' | 'warning' | 'destructive' | 'info' | 'secondary'
> = {
  queued: 'secondary',
  leased: 'info',
  running: 'info',
  succeeded: 'success',
  failed: 'destructive',
  cancelled: 'secondary',
  expired: 'warning',
};

export function BuildStateBadge({ state }: { state: BuildState }) {
  return <Badge variant={BUILD_VARIANTS[state]}>{state}</Badge>;
}

/** A labelled list of facts. */
export function Facts({ items }: { items: [ReactNode, ReactNode][] }) {
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1.5 text-sm">
      {items.map(([label, value], index) => (
        // oxlint-disable-next-line react/no-array-index-key -- static list
        <div key={index} className="contents">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0 break-words">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function JsonView({ value, className }: { value: unknown; className?: string }) {
  return <CodeBlock code={JSON.stringify(value, null, 2) ?? 'null'} className={className} />;
}

/** Test counts and reproducibility from a build report. */
export function EvidenceBadges({ evidence }: { evidence: Evidence }) {
  if (evidence.outcome === null)
    return <span className="text-xs text-muted-foreground">no report</span>;
  return (
    <span className="flex flex-wrap gap-1">
      <Badge variant={evidence.testsFailed === 0 ? 'success' : 'destructive'}>
        {evidence.testsPassed} passed
        {evidence.testsFailed > 0 ? `, ${evidence.testsFailed} failed` : ''}
      </Badge>
      {evidence.reproducible !== null && (
        <Badge variant={evidence.reproducible ? 'success' : 'warning'}>
          {evidence.reproducible ? 'reproducible' : 'not reproducible'}
        </Badge>
      )}
    </span>
  );
}

/** Items with a stable key per position, for ordered lists that have no identity of their own. */
export function keyed<T>(
  items: readonly T[],
  name: (item: T) => string | null,
): { key: string; item: T }[] {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = name(item) ?? 'item';
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: count === 1 ? base : `${base}#${count}`, item };
  });
}
