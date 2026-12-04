/**
 * The fake runtime's resolution of a page form's action sequence (ADR-0018), as the real
 * runtime does it (`crates/runtime/src/installations/steps.rs`): each transition with the record
 * its record source reads, needing the installation's `transition` grant on its collection, and
 * each action by name. Test support only.
 */

import { canonicalize } from '@eachform/protocol';
import type { FormSubmit, ResolvedForm, ResolvedRecord, UiTree } from '@eachform/protocol';

/**
 * The resolved steps of `submit`, or `null` when the panel is withheld (a transition of a
 * record the tree does not read, or a collection without the `transition` grant).
 */
export function fakeSteps(
  tree: UiTree,
  submit: FormSubmit,
  reads: ReadonlyMap<string, ResolvedRecord>,
  use: (collection: string, operation: string) => boolean,
  action: (name: string) => void,
): ResolvedForm['steps'] | null {
  const steps: NonNullable<ResolvedForm['steps']>[number][] = [];
  for (const step of submit.steps ?? []) {
    if ('action' in step) {
      action(step.action.name);
      steps.push({ id: step.id, action: step.action.name });
      continue;
    }
    const source = tree.data[step.transition.record];
    const read = source && 'record' in source ? reads.get(canonicalize(source.record)) : undefined;
    if (!read || !use(read.collection, 'transition')) return null;
    steps.push({ id: step.id, transition: read });
  }
  const [first, ...rest] = steps;
  return first === undefined ? undefined : [first, ...rest];
}
