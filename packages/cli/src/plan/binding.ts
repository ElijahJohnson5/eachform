import type { PlanBinding } from '@eachform/protocol';

/** A schema-valid plan binding by kind (the schema allows exactly one member). */
export type BindingKind =
  | { readonly kind: 'const'; readonly value: unknown }
  | { readonly kind: 'context'; readonly path: string }
  | { readonly kind: 'field'; readonly path: string };

/** Which kind of binding a schema-valid {@link PlanBinding} is. */
export function bindingKind(binding: PlanBinding): BindingKind {
  if (Object.hasOwn(binding, 'const')) return { kind: 'const', value: binding.const };
  if (binding.context !== undefined) return { kind: 'context', path: binding.context };
  return { kind: 'field', path: binding.field ?? '' };
}
