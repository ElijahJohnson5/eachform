/**
 * Field kind components (ADR-0035) the app leaves to the SDK's defaults: when the app styles its
 * form controls (a client module maps `Input`) and its catalog supports a kind, the kind's own
 * component (`DateInput`, `MoneyInput` …) should be mapped too, or those fields look unlike the
 * rest of its forms. The defaults work; this is advice, not a failure.
 */

import { readFileSync, statSync } from 'node:fs';

import { isClientModule, sourceFiles } from './doctor-files.ts';

/** The host component each field kind renders with. */
export const KIND_COMPONENTS: Readonly<Record<string, string>> = {
  date: 'DateInput',
  dateTime: 'DateTimeInput',
  money: 'MoneyInput',
  longText: 'TextArea',
  reference: 'ReferenceSelect',
};

/** The kinds a catalog document supports (`storage.fieldTypes`). */
export function catalogKinds(catalog: unknown): string[] {
  if (typeof catalog !== 'object' || catalog === null) return [];
  const storage: unknown = Reflect.get(catalog, 'storage');
  const types: unknown =
    typeof storage === 'object' && storage !== null ? Reflect.get(storage, 'fieldTypes') : null;
  return Array.isArray(types)
    ? types.filter((type): type is string => typeof type === 'string' && type in KIND_COMPONENTS)
    : [];
}

const mentions = (source: string, name: string): boolean =>
  new RegExp(`\\b${name}\\s*[:,}]`, 'u').test(source);

/**
 * Whether a catalog lets Studio author conditional fields (`storage.expressions` has
 * `conditions`, ADR-0037): their branches open and close through the `Reveal` component.
 */
export function catalogConditions(catalog: unknown): boolean {
  if (typeof catalog !== 'object' || catalog === null) return false;
  const storage: unknown = Reflect.get(catalog, 'storage');
  const expressions: unknown =
    typeof storage === 'object' && storage !== null ? Reflect.get(storage, 'expressions') : null;
  return Array.isArray(expressions) && expressions.includes('conditions');
}

/**
 * Kind components of `kinds` that no client module maps, when some client module maps `Input`;
 * empty when the app maps no form controls (it uses the defaults throughout).
 */
export function unstyledKinds(root: string, kinds: readonly string[]): string[] {
  const wanted = kinds.flatMap((kind) => {
    const name = KIND_COMPONENTS[kind];
    return name === undefined ? [] : [name];
  });
  return unmappedNextToInput(root, wanted);
}

/**
 * Components of `wanted` that no client module maps, when some client module maps `Input`;
 * empty when the app maps no form controls.
 */
export function unmappedNextToInput(root: string, wanted: readonly string[]): string[] {
  if (wanted.length === 0) return [];
  let stylesInputs = false;
  const mapped = new Set<string>();
  for (const file of sourceFiles(root)) {
    let source: string;
    try {
      if (statSync(file).size > 512 * 1024) continue;
      source = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    if (!isClientModule(source)) continue;
    if (mentions(source, 'Input')) stylesInputs = true;
    for (const name of wanted) if (mentions(source, name)) mapped.add(name);
  }
  return stylesInputs ? wanted.filter((name) => !mapped.has(name)) : [];
}
