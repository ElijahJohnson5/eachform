// The Console's own look for feature panels: the Eachform UI tree renders through these instead
// of the SDK's unstyled defaults, so a feature in a Console slot reads like the page around it
// (paper, ink, the state colours, the Console's cards, badges and alerts) in light and dark.
// Every panel says which feature added it: the Console is the provider's own product, and an
// operator should always see what is a feature and what is the Console.
import type {
  AlertProps,
  BadgeProps,
  ButtonProps,
  CheckboxProps,
  FieldProps,
  FormProps,
  HostComponents,
  InputProps,
  KeyValueProps,
  LinkProps,
  ListItemProps,
  ListProps,
  PanelFallbackProps,
  PanelProps,
  SelectProps,
  StackProps,
  SubmitStatusProps,
  TextProps,
} from '@eachform/react';
import { Link as InertiaLink } from '@inertiajs/react';
import { cn } from 'cn';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert.tsx';
import { Badge } from '@/components/ui/badge.tsx';
import { Button } from '@/components/ui/button.tsx';
import { Input, fieldClass } from '@/components/ui/input.tsx';
import { Label } from '@/components/ui/label.tsx';

const GAP = { sm: 'gap-2', md: 'gap-3', lg: 'gap-4' } as const;
const TEXT = { default: 'text-ink', muted: 'text-graphite', strong: 'font-semibold text-ink' };
const BADGE = {
  neutral: 'secondary',
  success: 'success',
  warning: 'warning',
  danger: 'destructive',
} as const;
// The Console's alert has no success tone of its own: the synced colours, on its shape.
const ALERT = {
  info: { variant: 'seal', className: undefined },
  success: { variant: 'default', className: 'border-l-synced bg-synced-soft ring-0' },
  warning: { variant: 'warning', className: undefined },
  danger: { variant: 'destructive', className: undefined },
} as const;
const STATUS = {
  idle: '',
  pending: 'text-graphite',
  success: 'text-synced',
  error: 'text-halted',
  conflict: 'text-halted',
} as const;

const invalid = ({ error, errorId }: FieldProps) =>
  error === undefined ? {} : { 'aria-invalid': true, 'aria-describedby': errorId };

const FieldError = ({ error, errorId }: FieldProps) =>
  error === undefined ? null : (
    <p id={errorId} className="text-[0.8rem] text-halted" dir="auto">
      {error}
    </p>
  );

const FieldLabel = ({ id, label, required }: FieldProps) => (
  <Label htmlFor={id}>
    <span dir="auto">{label}</span>
    {required && <span className="text-xs font-normal text-graphite">Required</span>}
  </Label>
);

/** A panel: one of the Console's surfaces, signed with the feature that added it. */
export function ConsolePanel({ feature, children }: PanelProps) {
  return (
    <section
      className="grid min-w-0 gap-3 rounded-lg border border-rule bg-surface p-5 text-sm text-ink"
      data-feature={feature}
    >
      <div className="grid min-w-0 gap-3">{children}</div>
      {feature !== undefined && (
        <p className="border-t border-rule pt-2.5 text-xs text-graphite">
          Added by the feature <code className="font-mono text-[0.95em] text-ink">{feature}</code>
        </p>
      )}
    </section>
  );
}

/** What stands in for a panel that could not be shown: quiet, with the id support asks for. */
export function ConsolePanelFallback({ diagnosticId }: PanelFallbackProps) {
  return (
    <p className="text-sm text-graphite">
      This part of the page could not be shown.
      {diagnosticId !== undefined && (
        <>
          {' '}
          Diagnostic id <code className="font-mono text-xs text-ink">{diagnosticId}</code>.
        </>
      )}
    </p>
  );
}

export const consoleComponents: Partial<HostComponents> = {
  Panel: ConsolePanel,
  PanelFallback: ConsolePanelFallback,
  Stack: ({ gap, children }: StackProps) => (
    <div className={cn('grid min-w-0', GAP[gap])}>{children}</div>
  ),
  Columns: ({ cells, children }) => (
    <div
      className={cn(
        'grid min-w-0 gap-4',
        cells === 2 && 'md:grid-cols-2',
        cells === 3 && 'md:grid-cols-3',
      )}
    >
      {children}
    </div>
  ),
  Text: ({ tone, children }: TextProps) => (
    <p className={cn('text-sm leading-relaxed', TEXT[tone])} dir="auto">
      {children}
    </p>
  ),
  Badge: ({ tone, children }: BadgeProps) => (
    <Badge variant={BADGE[tone]} className="mr-1.5" dir="auto">
      {children}
    </Badge>
  ),
  Alert: ({ tone, title, children }: AlertProps) => (
    <Alert
      variant={ALERT[tone].variant}
      className={ALERT[tone].className}
      role={tone === 'danger' ? 'alert' : 'status'}
    >
      {title !== undefined && <AlertTitle dir="auto">{title}</AlertTitle>}
      <AlertDescription dir="auto" className={tone === 'danger' ? 'text-halted' : undefined}>
        {children}
      </AlertDescription>
    </Alert>
  ),
  // Label over value in a ruled grid, the way the Console lays out facts about a release.
  KeyValue: ({ items }: KeyValueProps) => (
    <dl className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-x-6 gap-y-3 text-sm">
      {items.map((item) => (
        <div key={item.label} className="grid min-w-0 content-start gap-0.5">
          <dt className="text-xs text-graphite" dir="auto">
            {item.label}
          </dt>
          <dd
            className={cn(
              'min-w-0 font-medium break-words text-ink',
              (item.kind === 'money' || item.kind === 'date' || item.kind === 'dateTime') &&
                'tabular-nums',
              item.kind === 'longText' && 'whitespace-pre-line',
            )}
            dir="auto"
          >
            {item.value === '' ? (
              <>
                <span aria-hidden="true" className="font-normal text-graphite">
                  —
                </span>
                <span className="sr-only">Not set</span>
              </>
            ) : item.href === undefined ? (
              item.value
            ) : (
              <InertiaLink
                href={item.href}
                className="underline decoration-rule-strong underline-offset-4 hover:decoration-ink"
              >
                {item.value}
              </InertiaLink>
            )}
          </dd>
        </div>
      ))}
    </dl>
  ),
  List: ({ count, children }: ListProps) =>
    count === 0 ? (
      <p className="rounded-md border border-dashed border-rule-strong px-4 py-4 text-center text-sm text-graphite">
        Nothing here yet.
      </p>
    ) : (
      <ul className="divide-y divide-rule rounded-md border border-rule">{children}</ul>
    ),
  ListItem: ({ children, actions }: ListItemProps) => (
    <li className="flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="min-w-0">{children}</div>
      {actions !== undefined && <div className="flex shrink-0 flex-wrap gap-3">{actions}</div>}
    </li>
  ),
  // A link to a feature page gets its Console URL from the page routes (console-slot.tsx); one
  // without a URL (a page this member cannot open) stays text.
  Link: ({ href, children }: LinkProps) =>
    href === undefined ? (
      <span className="text-sm font-medium text-ink" dir="auto">
        {children}
      </span>
    ) : (
      <InertiaLink
        href={href}
        className="text-sm font-medium text-ink underline decoration-rule-strong underline-offset-4 hover:decoration-ink"
        dir="auto"
      >
        {children}
      </InertiaLink>
    ),
  Button: ({ id, label, type, pending, onClick, describedBy }: ButtonProps) => (
    <Button
      id={id}
      type={type}
      size="sm"
      // A form's submit reads like the Console's own forms; an action trigger stays quiet.
      variant={type === 'submit' ? 'default' : 'outline'}
      className="w-fit"
      aria-disabled={pending || undefined}
      aria-describedby={describedBy}
      dir="auto"
      onClick={onClick}
    >
      {label}
    </Button>
  ),
  Form: ({ id, onSubmit, pending, statusId, children }: FormProps) => (
    <form
      id={id}
      className="grid gap-3"
      noValidate
      aria-busy={pending || undefined}
      aria-describedby={statusId}
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      {children}
    </form>
  ),
  Input: (props: InputProps) => (
    <div className="grid gap-1.5">
      <FieldLabel {...props} />
      <Input
        id={props.id}
        name={props.name}
        type={props.inputType}
        dir="auto"
        value={props.value}
        disabled={props.disabled}
        required={props.required}
        {...(props.maxLength === undefined ? {} : { maxLength: props.maxLength })}
        {...(props.min === undefined ? {} : { min: props.min })}
        {...(props.max === undefined ? {} : { max: props.max })}
        onChange={(event) => props.onChange(event.currentTarget.value)}
        {...invalid(props)}
      />
      <FieldError {...props} />
    </div>
  ),
  Select: (props: SelectProps) => (
    <div className="grid gap-1.5">
      <FieldLabel {...props} />
      <select
        id={props.id}
        name={props.name}
        className={cn(fieldClass, 'h-8 max-w-80 px-2')}
        value={props.value}
        disabled={props.disabled}
        required={props.required}
        onChange={(event) => props.onChange(event.currentTarget.value)}
        {...invalid(props)}
      >
        <option value="">{props.placeholder}</option>
        {props.options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
      <FieldError {...props} />
    </div>
  ),
  Checkbox: (props: CheckboxProps) => (
    <div className="grid gap-1">
      <div className="flex items-center gap-2">
        <input
          id={props.id}
          name={props.name}
          type="checkbox"
          className="size-4 accent-seal"
          checked={props.checked}
          disabled={props.disabled}
          required={props.required}
          onChange={(event) => props.onChange(event.currentTarget.checked)}
          {...invalid(props)}
        />
        <FieldLabel {...props} />
      </div>
      <FieldError {...props} />
    </div>
  ),
  SubmitStatus: ({ id, state, message, onReload, reloadLabel }: SubmitStatusProps) => {
    const urgent = state === 'error' || state === 'conflict';
    return (
      <div
        key={urgent ? 'alert' : 'status'}
        id={id}
        role={urgent ? 'alert' : 'status'}
        className={cn('text-sm', STATUS[state])}
      >
        {message !== '' && <p dir="auto">{message}</p>}
        {state === 'conflict' && onReload !== undefined && (
          <Button type="button" size="sm" variant="outline" className="mt-2" onClick={onReload}>
            {reloadLabel}
          </Button>
        )}
      </div>
    );
  },
};
