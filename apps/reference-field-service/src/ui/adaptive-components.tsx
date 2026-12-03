'use client';

// FieldOps styles for feature panels: the Adaptive UI tree renders through these instead of the
// SDK's unstyled defaults, so features look like the rest of the app. A client module, so the
// job page (a server component) can hand them to <AdaptiveSlot>.
import type {
  AlertProps,
  BadgeProps,
  HostComponents,
  KeyValueProps,
  PanelProps,
  StackProps,
  TextProps,
} from '@adaptive/react';

const GAP = { sm: 'space-y-2', md: 'space-y-3', lg: 'space-y-4' } as const;
const TEXT = { default: 'text-slate-900', muted: 'text-slate-600', strong: 'font-semibold' };
const BADGE = {
  neutral: 'bg-slate-100 text-slate-700 ring-slate-300',
  success: 'bg-emerald-50 text-emerald-800 ring-emerald-300',
  warning: 'bg-amber-50 text-amber-800 ring-amber-300',
  danger: 'bg-red-50 text-red-800 ring-red-300',
} as const;
const ALERT = {
  info: 'border-blue-200 bg-blue-50 text-blue-900',
  success: 'border-emerald-200 bg-emerald-50 text-emerald-900',
  warning: 'border-amber-200 bg-amber-50 text-amber-900',
  danger: 'border-red-200 bg-red-50 text-red-900',
} as const;

export const fieldOpsComponents: Partial<HostComponents> = {
  // Each feature panel is a card, like the page's own sidebar cards.
  Panel: ({ children }: PanelProps) => (
    <div className="rounded-lg border border-slate-200 bg-white p-5">{children}</div>
  ),
  Stack: ({ gap, children }: StackProps) => <div className={GAP[gap]}>{children}</div>,
  Text: ({ tone, children }: TextProps) => (
    <p className={`text-sm ${TEXT[tone]}`} dir="auto">
      {children}
    </p>
  ),
  Badge: ({ tone, children }: BadgeProps) => (
    <span
      className={`mr-2 inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset ${BADGE[tone]}`}
      dir="auto"
    >
      {children}
    </span>
  ),
  Alert: ({ tone, title, children }: AlertProps) => (
    <div
      className={`rounded-md border p-3 text-sm ${ALERT[tone]}`}
      role={tone === 'danger' ? 'alert' : 'status'}
    >
      {title !== undefined && (
        <p className="font-semibold" dir="auto">
          {title}
        </p>
      )}
      <p dir="auto">{children}</p>
    </div>
  ),
  KeyValue: ({ items }: KeyValueProps) => (
    <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-sm">
      {items.map((item) => (
        <div key={item.label} className="contents">
          <dt className="text-slate-500" dir="auto">
            {item.label}
          </dt>
          <dd className="font-medium" dir="auto">
            {item.value}
          </dd>
        </div>
      ))}
    </dl>
  ),
};
