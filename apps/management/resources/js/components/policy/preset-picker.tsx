import { cn } from 'cn';
import { CheckIcon } from 'lucide-react';

import { plural } from '@/lib/format.ts';
import { policyDifferences } from '@/lib/policy-diff.ts';
import { PRESETS, applyPreset } from '@/lib/policy.ts';
import type { PresetName, Presets, PublishPolicy } from '@/lib/policy.ts';

const ORDER: PresetName[] = ['review-everything', 'recommended', 'open'];

/**
 * The three starting points as a radio group, each explained in one sentence, with what choosing
 * it would change in the draft (rules and default only: limits, scope and preview stay).
 */
/** A difference that makes something go live on its own (not one that stops it). */
function startsPublishing(line: string): boolean {
  return line.includes('published automatically') && !line.includes('was published automatically');
}

export function PresetPicker({
  draft,
  presets,
  editable,
  onPick,
}: {
  draft: PublishPolicy;
  presets: Presets;
  editable: boolean;
  onPick: (next: PublishPolicy) => void;
}) {
  return (
    <fieldset className="grid gap-3">
      <legend className="sr-only">Preset</legend>
      <div className="grid gap-3 md:grid-cols-3">
        {ORDER.map((name) => {
          const preset = presets[name];
          if (preset === undefined) return null;
          const chosen = draft.preset === name;
          const changes = chosen
            ? []
            : policyDifferences(draft, applyPreset(draft, preset)).filter(
                (line) => !line.startsWith('Now '),
              );
          return (
            <label
              key={name}
              className={cn(
                'relative grid content-start gap-1.5 rounded-lg border bg-surface p-4 transition-colors has-focus-visible:ring-3 has-focus-visible:ring-seal/30',
                chosen
                  ? 'border-ink shadow-[inset_0_0_0_1px_var(--ink)]'
                  : 'border-rule hover:border-rule-strong',
                editable ? 'cursor-pointer' : 'cursor-default',
              )}
            >
              <input
                type="radio"
                name="preset"
                value={name}
                checked={chosen}
                disabled={!editable && !chosen}
                onChange={() => onPick(applyPreset(draft, preset))}
                className="sr-only"
              />
              <span className="flex items-center justify-between gap-2">
                <span className="font-bold">{PRESETS[name].title}</span>
                {chosen && (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold">
                    <CheckIcon aria-hidden className="size-3.5" />
                    Chosen
                  </span>
                )}
              </span>
              <span className="text-sm text-pretty text-graphite">{PRESETS[name].sentence}</span>
              {!chosen && changes.length > 0 && (
                <span className="mt-1 text-xs text-pretty text-graphite">
                  Switching changes {plural(changes.length, 'thing')}:{' '}
                  {/* Lead with what starts going live on its own: that's what a preset is for. */}
                  {(changes.find(startsPublishing) ?? changes[0])?.replace(/\.$/, '')}
                  {changes.length > 1 ? '…' : '.'}
                </span>
              )}
            </label>
          );
        })}
      </div>
      {draft.preset === 'custom' && (
        <p className="text-sm text-graphite">
          Your rules no longer match a preset exactly. Pick one to start over from it; limits, who
          it applies to and preview data stay as they are.
        </p>
      )}
    </fieldset>
  );
}
