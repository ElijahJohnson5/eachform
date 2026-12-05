import { cn } from 'cn';
import { Switch } from 'radix-ui';

import { EmptyState } from '@/components/common.tsx';
import { allowedActions } from '@/lib/policy.ts';
import type { PublishPolicy } from '@/lib/policy.ts';
import { humanize } from '@/lib/vocabulary.ts';
import type { PolicyPageData } from '@/types/policy.ts';

/**
 * Every action the catalog lets tenants author, with "Tenants can use without review". Off by
 * default: an action registered later starts off, so the policy fails closed. Under a default of
 * "publish", every action already goes live, and the switches would change nothing.
 */
export function ActionSwitches({
  actions,
  draft,
  editable,
  onToggle,
}: {
  actions: PolicyPageData['actions'];
  draft: PublishPolicy;
  editable: boolean;
  onToggle: (action: string, allowed: boolean) => void;
}) {
  const allowed = allowedActions(draft);
  const everything = draft.default === 'permit';
  const unknown = allowed.filter((name) => !actions.some((action) => action.name === name));
  if (actions.length === 0 && unknown.length === 0) {
    return (
      <EmptyState title="No actions to list yet">
        Actions come from your app’s capability catalog. Once one is registered for the active
        contract, each action tenants can author appears here, switched off.
      </EmptyState>
    );
  }
  return (
    <div className="grid gap-3">
      {everything && (
        <p className="rounded-md bg-synced-soft/60 px-3 py-2 text-sm text-pretty">
          Anything no rule covers is published automatically, so tenants can already use every
          action without review. The switches matter again if you choose another outcome for it.
        </p>
      )}
      <ul className="grid">
        {[
          ...actions,
          ...unknown.map((name) => ({
            name,
            description: 'No longer in your capability catalog; tenants can’t author it now.',
            meaning: null,
            permissions: [],
          })),
        ].map((action) => {
          const on = allowed.includes(action.name);
          const id = `action-${action.name}`;
          return (
            <li
              key={action.name}
              className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1 border-b border-rule/70 py-3 first:pt-0 last:border-b-0"
            >
              <div className="grid min-w-0 gap-0.5">
                <label htmlFor={id} className="font-semibold">
                  {humanize(action.name.split('.').at(-1) ?? action.name)}{' '}
                  <code className="text-xs font-normal text-graphite">{action.name}</code>
                </label>
                <p id={`${id}-description`} className="text-sm text-pretty text-graphite">
                  {action.description}
                  {action.meaning !== null && ` ${action.meaning}`}
                </p>
              </div>
              <span className="flex items-center gap-2 pt-0.5">
                <span
                  aria-hidden
                  className={cn('text-xs font-semibold', on ? 'text-synced' : 'text-graphite')}
                >
                  {on ? 'Without review' : 'Needs review'}
                </span>
                <Switch.Root
                  id={id}
                  checked={on}
                  disabled={!editable || everything}
                  aria-describedby={`${id}-description`}
                  aria-label={`Tenants can use ${action.name} without review`}
                  onCheckedChange={(checked) => onToggle(action.name, checked)}
                  className="relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-rule-strong bg-rule transition-colors outline-none focus-visible:ring-3 focus-visible:ring-seal/35 disabled:cursor-not-allowed disabled:opacity-50 data-[state=checked]:border-synced data-[state=checked]:bg-synced"
                >
                  <Switch.Thumb className="block size-4 translate-x-0.5 rounded-full bg-surface shadow-sm transition-transform data-[state=checked]:translate-x-4" />
                </Switch.Root>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
