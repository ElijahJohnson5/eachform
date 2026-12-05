import { ArrowDownIcon, ArrowUpIcon, LockIcon } from 'lucide-react';

import { OutcomeControl } from '@/components/policy/outcome.tsx';
import { StatusPill } from '@/components/status.tsx';
import { Button } from '@/components/ui/button';
import {
  FLOORS,
  NO_REVIEW_ACTIONS,
  allowedActions,
  floorLabel,
  ruleDetail,
  ruleTitle,
} from '@/lib/policy.ts';
import type { Outcome, PublishPolicy } from '@/lib/policy.ts';
import { list } from '@/lib/vocabulary.ts';

/**
 * The policy's rules as sentences with what happens to a matching change, then the default for
 * anything no rule covers, then the floors no policy can loosen (read-only, with why).
 */
export function RuleTable({
  policy,
  editable,
  onOutcome,
  onMove,
  onDefault,
}: {
  policy: PublishPolicy;
  editable: boolean;
  onOutcome: (id: string, outcome: Outcome) => void;
  onMove: (id: string, by: -1 | 1) => void;
  onDefault: (outcome: Outcome) => void;
}) {
  const actions = allowedActions(policy);
  return (
    <div className="grid gap-5">
      {policy.rules.length === 0 ? (
        <p className="rounded-md border border-dashed border-rule-strong bg-sunken/50 px-4 py-3 text-sm text-graphite">
          No rules: every change takes the outcome below. Start from Recommended to publish safe
          changes automatically.
        </p>
      ) : (
        <ol className="grid" aria-label="Rules, first match decides">
          {policy.rules.map((rule, index) => {
            const title = ruleTitle(rule);
            const detail =
              rule.id === NO_REVIEW_ACTIONS
                ? actions.length === 0
                  ? 'No action is switched on yet, so this rule matches nothing.'
                  : `Switched on: ${list(actions)}.`
                : ruleDetail(rule);
            return (
              <li
                key={rule.id}
                className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 border-b border-rule/70 py-3 first:pt-0 last:border-b-0 sm:grid-cols-[1.5rem_minmax(0,1fr)_auto]"
              >
                <span
                  aria-hidden
                  className="pt-0.5 text-right font-mono text-xs text-graphite tabular-nums"
                >
                  {index + 1}
                </span>
                <div className="grid min-w-0 gap-0.5">
                  <p className="font-semibold text-pretty">{title}</p>
                  {detail !== null && <p className="text-sm text-pretty text-graphite">{detail}</p>}
                </div>
                <div className="col-start-2 flex flex-wrap items-center gap-2 sm:col-start-3 sm:justify-end">
                  <OutcomeControl
                    name={`rule-${rule.id}`}
                    label={`What happens to: ${title}`}
                    value={rule.then}
                    disabled={!editable}
                    onChange={(outcome) => onOutcome(rule.id, outcome)}
                  />
                  {editable && policy.rules.length > 1 && (
                    <span className="flex gap-0.5">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        disabled={index === 0}
                        aria-label={`Move “${title}” up`}
                        onClick={() => onMove(rule.id, -1)}
                      >
                        <ArrowUpIcon />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        disabled={index === policy.rules.length - 1}
                        aria-label={`Move “${title}” down`}
                        onClick={() => onMove(rule.id, 1)}
                      >
                        <ArrowDownIcon />
                      </Button>
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      <div className="grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 rounded-md bg-sunken px-0 py-3 pr-3 sm:grid-cols-[1.5rem_minmax(0,1fr)_auto] sm:items-center">
        <span />
        <div className="grid gap-0.5">
          <p className="font-semibold">Anything no rule covers</p>
          <p className="text-sm text-graphite">
            Including actions you haven’t switched on and anything new to Eachform.
          </p>
        </div>
        <div className="col-start-2 sm:col-start-3 sm:justify-self-end">
          <OutcomeControl
            name="default"
            label="What happens to anything no rule covers"
            value={policy.default}
            disabled={!editable}
            onChange={onDefault}
          />
        </div>
      </div>

      <div className="grid gap-2">
        <h3 className="flex items-center gap-2 text-sm font-bold">
          <LockIcon aria-hidden className="size-3.5 text-graphite" />
          Always, whatever the rules say
        </h3>
        <ul className="grid gap-px overflow-hidden rounded-md border border-rule bg-rule">
          {FLOORS.map((floor) => (
            <li
              key={floor.key}
              className="grid gap-1.5 bg-surface px-4 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-start sm:gap-4"
            >
              <div className="grid gap-0.5">
                <p className="font-semibold text-pretty">{floor.title}</p>
                <p className="text-sm text-pretty text-graphite">{floor.why}</p>
              </div>
              <span className="sm:justify-self-end">
                <StatusPill tone={policy.floors[floor.key] === 'deny' ? 'bad' : 'warn'}>
                  {floorLabel(policy.floors[floor.key])}
                </StatusPill>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
