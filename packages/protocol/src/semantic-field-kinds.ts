// Field kind checks of record schemas (ADR-0035): a `kind` comes with exactly its own keywords.
// Mirrors crates/protocol/src/semantic/field_kinds.rs.

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Checks the field kinds of a record or field schema and of the schemas nested in it: `entity`
 * exactly with `reference`, `currency` exactly with `money`, no `enum` or `const` with any kind,
 * no length bounds on `date` and `dateTime`, no `multipleOf` on `money`.
 *
 * @throws {Error} naming the first offending schema
 */
export function checkFieldKinds(schema: unknown, path: string): void {
  if (!isObject(schema)) return;
  const kind = typeof schema['kind'] === 'string' ? schema['kind'] : undefined;
  const has = (keyword: string): boolean => Object.hasOwn(schema, keyword);
  if (has('entity') !== (kind === 'reference')) {
    throw new Error(`${path}: \`entity\` comes exactly with kind \`reference\``);
  }
  if (has('currency') !== (kind === 'money')) {
    throw new Error(`${path}: \`currency\` comes exactly with kind \`money\``);
  }
  if (kind !== undefined) {
    const keyword = ['enum', 'const'].find(has);
    if (keyword !== undefined)
      throw new Error(`${path}: a \`${kind}\` field has no \`${keyword}\``);
    if ((kind === 'date' || kind === 'dateTime') && (has('minLength') || has('maxLength'))) {
      throw new Error(`${path}: a \`${kind}\` field has no length bounds`);
    }
    if (kind === 'money' && has('multipleOf')) {
      throw new Error(`${path}: a \`money\` field has no \`multipleOf\``);
    }
  }
  const properties = schema['properties'];
  if (isObject(properties)) {
    for (const [name, property] of Object.entries(properties)) {
      checkFieldKinds(property, `${path}.properties.${name}`);
    }
  }
  if (schema['type'] === 'array') checkFieldKinds(schema['items'], `${path}.items`);
}
