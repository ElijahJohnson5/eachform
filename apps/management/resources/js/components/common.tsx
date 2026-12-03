import { cn } from 'cn';
import {
  BanIcon,
  CheckIcon,
  CircleDashedIcon,
  CopyIcon,
  LoaderIcon,
  TimerOffIcon,
  XIcon,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { digestHex, formatRelative, formatTime, hexGroups } from '@/lib/format.ts';
import type { BuildState, Evidence } from '@/types/index.ts';

/** The title block of a page: what it is, one line on what it is for, and its main actions. */
export function PageHeader({
  title,
  description,
  actions,
  meta,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  /** Facts about the subject shown under the title (state, digest, counts). */
  meta?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3 pb-1">
      <div className="grid max-w-3xl min-w-0 gap-1.5">
        <h1 className="text-[1.65rem] leading-tight font-bold tracking-[-0.02em] text-balance">
          {title}
        </h1>
        {description !== undefined && (
          <p className="text-[0.92rem] text-pretty text-graphite">{description}</p>
        )}
        {meta !== undefined && (
          <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm">{meta}</div>
        )}
      </div>
      {actions !== undefined && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </header>
  );
}

/** A panel of the page with its own heading. */
export function Section({
  title,
  description,
  actions,
  children,
  className,
  id,
}: {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <section
      id={id}
      className={cn(
        'grid min-w-0 content-start gap-4 rounded-lg border border-rule bg-surface p-5',
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="grid min-w-0 gap-0.5">
          <h2 className="text-[0.98rem] leading-snug font-bold tracking-[-0.01em]">{title}</h2>
          {description !== undefined && (
            <p className="max-w-[70ch] text-sm text-graphite">{description}</p>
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

export function EmptyState({
  title,
  children,
  action,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="grid justify-items-start gap-1.5 rounded-md border border-dashed border-rule-strong bg-sunken/50 px-4 py-4 text-sm">
      <p className="font-semibold">{title}</p>
      {children !== undefined && <div className="text-graphite">{children}</div>}
      {action !== undefined && <div className="mt-1">{action}</div>}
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
      className="text-graphite hover:text-ink"
      onClick={() => void copy()}
    >
      {copied ? <CheckIcon className="text-synced" /> : <CopyIcon />}
    </Button>
  );
}

/**
 * Hex in groups of four. The groups are inline spans with margins, not spaces, so the text (and
 * what a selection copies) is exactly the value.
 */
export function HexGroups({ hex, className }: { hex: string; className?: string }) {
  return (
    <>
      {hexGroups(hex).map((group, index) => (
        // oxlint-disable-next-line react/no-array-index-key -- position is the identity
        <span key={index} className={cn('mr-[0.4ch] last:mr-0', className)}>
          {group}
        </span>
      ))}
    </>
  );
}

/**
 * A digest. Violet marks it as bound content: shortened to its first 12 hex digits in three
 * groups, the full value in its title and copy button; `full` shows all of it, grouped.
 */
export function Digest({
  value,
  full = false,
  copy = true,
  className,
}: {
  value: string | null | undefined;
  full?: boolean;
  copy?: boolean;
  className?: string;
}) {
  if (value === null || value === undefined) return <span className="text-graphite">—</span>;
  const hex = digestHex(value);
  const algorithm = value.length > hex.length ? value.slice(0, value.length - hex.length) : '';
  return (
    <span className={cn('inline-flex max-w-full items-center gap-0.5 align-middle', className)}>
      <span
        title={value}
        className={cn(
          'rounded-sm bg-seal-soft px-1.5 py-px font-mono text-[0.78rem] leading-5 text-seal-ink',
          full ? 'break-all' : 'whitespace-nowrap',
        )}
      >
        {full ? (
          <>
            <span className="opacity-60">{algorithm}</span>
            <HexGroups hex={hex} />
          </>
        ) : (
          <>
            <HexGroups hex={hex.slice(0, 12)} />…
          </>
        )}
      </span>
      {copy && <CopyButton value={value} label="Copy digest" />}
    </span>
  );
}

export function CodeBlock({ code, className }: { code: string; className?: string }) {
  return (
    <div className={cn('group relative min-w-0', className)}>
      <pre className="overflow-x-auto rounded-md bg-code p-3.5 pr-10 font-mono text-[0.78rem] leading-relaxed text-code-ink">
        <code>{code}</code>
      </pre>
      <div className="absolute top-2 right-2 rounded-sm bg-code [&_button]:text-code-ink/70 [&_button:hover]:bg-white/10 [&_button:hover]:text-code-ink">
        <CopyButton value={code} />
      </div>
    </div>
  );
}

export function FieldError({ message, id }: { message: string | undefined; id?: string }) {
  if (message === undefined || message === '') return null;
  return (
    <p id={id} role="alert" className="text-sm font-medium text-halted">
      {message}
    </p>
  );
}

/** What a state means to an operator. */
export type Tone = 'ok' | 'warn' | 'bad' | 'idle' | 'busy';

const TONE_TEXT: Record<Tone, string> = {
  ok: 'text-synced',
  warn: 'text-drift',
  bad: 'text-halted',
  idle: 'text-dormant',
  busy: 'text-seal',
};

const TONE_DOT: Record<Tone, string> = {
  ok: 'bg-synced',
  warn: 'bg-drift',
  bad: 'bg-halted',
  idle: 'bg-dormant/60',
  busy: 'bg-seal',
};

export function StateDot({ tone, className }: { tone: Tone; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('inline-block size-2 shrink-0 rounded-full', TONE_DOT[tone], className)}
    />
  );
}

/** A state as a coloured dot and its word. */
export function StateLabel({
  tone,
  children,
  className,
}: {
  tone: Tone;
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 font-semibold whitespace-nowrap',
        TONE_TEXT[tone],
        className,
      )}
    >
      <StateDot tone={tone} />
      {children}
    </span>
  );
}

function known(value: number | null | undefined): value is number {
  return value !== null && value !== undefined;
}

/**
 * Desired against acknowledged generation, the console's central reading: the generation the
 * control plane published, a link, and the generation a runtime activated. A solid link is in
 * sync; a broken one is behind.
 */
export function GenerationSync({
  desired,
  acked,
  className,
}: {
  desired: number | null | undefined;
  acked: number | null | undefined;
  className?: string;
}) {
  const tone: Tone = !known(desired)
    ? 'idle'
    : !known(acked)
      ? 'idle'
      : acked >= desired
        ? 'ok'
        : 'warn';
  const label = !known(desired)
    ? 'nothing published'
    : !known(acked)
      ? 'no ack'
      : acked >= desired
        ? 'in sync'
        : `${desired - acked} behind`;
  return (
    <span
      className={cn('inline-flex items-center gap-2 whitespace-nowrap', className)}
      title="Desired generation (published) and acknowledged generation (activated by the runtime)"
    >
      <span className="inline-flex items-center gap-1 font-mono text-[0.95rem] font-semibold">
        <span className="text-seal-ink">{known(desired) ? desired : '—'}</span>
        <svg
          aria-hidden
          viewBox="0 0 22 10"
          className={cn(
            'h-2.5 w-[1.4rem]',
            tone === 'ok' && 'text-synced',
            tone === 'warn' && 'text-drift',
            tone === 'idle' && 'text-dormant/70',
          )}
        >
          <path
            d="M1 5h17"
            stroke="currentColor"
            strokeWidth="2"
            strokeDasharray={tone === 'ok' ? undefined : tone === 'warn' ? '3 2.5' : '1.5 2.5'}
          />
          <path d="M15 1.5 19.5 5 15 8.5" fill="none" stroke="currentColor" strokeWidth="2" />
        </svg>
        <span className={cn(tone === 'warn' && 'text-drift', tone === 'idle' && 'text-dormant')}>
          {known(acked) ? acked : '—'}
        </span>
      </span>
      <span className={cn('text-xs font-semibold', TONE_TEXT[tone])}>{label}</span>
    </span>
  );
}

/** Re-renders every `ms` so relative times stay true while a page is open. */
export function useNow(ms = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(timer);
  }, [ms]);
  return now;
}

/** A time as "5 min ago", the exact time on hover. */
export function RelativeTime({
  value,
  className,
}: {
  value: string | null | undefined;
  className?: string;
}) {
  const now = useNow();
  if (value === null || value === undefined) return <span className="text-graphite">—</span>;
  return (
    <time dateTime={value} title={formatTime(value)} className={cn('whitespace-nowrap', className)}>
      {formatRelative(value, now)}
    </time>
  );
}

/**
 * How much of a generation's lease is left: a runtime may keep using it without the control
 * plane until `notAfter`. The control plane reissues at half, so less than half left means a
 * reissue is overdue.
 */
export function LeaseClock({
  issuedAt,
  notAfter,
  className,
}: {
  issuedAt: string;
  notAfter: string;
  className?: string;
}) {
  const now = useNow();
  const start = new Date(issuedAt).getTime();
  const end = new Date(notAfter).getTime();
  const left = Math.max(0, Math.min(1, (end - now) / Math.max(1, end - start)));
  const tone: Tone = end <= now ? 'bad' : left < 0.4 ? 'warn' : 'ok';
  return (
    <span
      className={cn('inline-flex items-center gap-2 whitespace-nowrap', className)}
      title={`Valid until ${formatTime(notAfter)}`}
    >
      <span aria-hidden className="relative h-1.5 w-12 overflow-hidden rounded-full bg-rule">
        <span
          className={cn('absolute inset-y-0 left-0 rounded-full', TONE_DOT[tone])}
          style={{ width: `${Math.round(left * 100)}%` }}
        />
      </span>
      <span className={cn('text-sm', tone !== 'ok' && `font-semibold ${TONE_TEXT[tone]}`)}>
        {end <= now
          ? `expired ${formatRelative(notAfter, now)}`
          : `ends ${formatRelative(notAfter, now)}`}
      </span>
    </span>
  );
}

const BUILD_STATES: Record<
  BuildState,
  { variant: 'success' | 'warning' | 'destructive' | 'info' | 'secondary'; icon: ReactNode }
> = {
  queued: { variant: 'secondary', icon: <CircleDashedIcon /> },
  leased: { variant: 'info', icon: <LoaderIcon className="motion-safe:animate-spin" /> },
  running: { variant: 'info', icon: <LoaderIcon className="motion-safe:animate-spin" /> },
  succeeded: { variant: 'success', icon: <CheckIcon /> },
  failed: { variant: 'destructive', icon: <XIcon /> },
  cancelled: { variant: 'secondary', icon: <BanIcon /> },
  expired: { variant: 'warning', icon: <TimerOffIcon /> },
};

export function BuildStateBadge({ state }: { state: BuildState }) {
  const { variant, icon } = BUILD_STATES[state];
  return (
    <Badge variant={variant}>
      {icon}
      {state}
    </Badge>
  );
}

/** A labelled list of facts. */
export function Facts({
  items,
  className,
}: {
  items: [ReactNode, ReactNode][];
  className?: string;
}) {
  return (
    <dl
      className={cn(
        'grid grid-cols-[minmax(8rem,max-content)_1fr] gap-x-6 text-sm [&>div]:contents',
        className,
      )}
    >
      {items.map(([label, value], index) => (
        // oxlint-disable-next-line react/no-array-index-key -- static list
        <div key={index}>
          <dt className="border-b border-rule/70 py-2 text-graphite">{label}</dt>
          <dd className="min-w-0 border-b border-rule/70 py-2 break-words">{value}</dd>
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
  if (evidence.outcome === null) return <span className="text-xs text-graphite">no report</span>;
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
