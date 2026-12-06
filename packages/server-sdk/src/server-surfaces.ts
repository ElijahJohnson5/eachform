/**
 * SDK-internal: the UI surfaces of `EachformServer`: slot and page surface registration (with
 * their resource and action allowlists) and the route context of a page surface.
 */
import { checkCatalogOptions } from './catalog-options.ts';
import { EachformConfigError } from './errors.ts';
import type {
  AccessClassOptions,
  PageSurfaceOptions,
  RegisteredPageSurface,
  RegisteredSlot,
  SlotOptions,
  SlotRecordOptions,
} from './registry.ts';
import type { SchemaSource } from './schema.ts';
import { assertNew, commitRegistration, registrationSchema } from './server-registration.ts';
import type { ServerState } from './server-state.ts';
import { contextProperties, registerAccessClasses, slotRecords } from './server-validation.ts';
import { warmUpSlotValidators } from './slot-handler.ts';

/**
 * Validates a slot's resource or action allowlist: an array of distinct names of primitives
 * registered already, each needing only permissions the slot itself requires (unless
 * `slotPermissions` is `null`: a page surface's actions).
 */
function slotAllowlist(
  label: string,
  kind: 'resource' | 'action',
  names: readonly string[] | undefined,
  registered: ReadonlyMap<string, { readonly permissions: readonly string[] }>,
  slotPermissions: readonly string[] | null,
): ReadonlySet<string> {
  if (names === undefined) return new Set();
  const plural = `${kind}s`;
  if (!Array.isArray(names)) {
    throw new EachformConfigError(`${label}: ${plural} must be an array of ${kind} names`);
  }
  const allowed = new Set<string>();
  for (const name of names) {
    if (typeof name !== 'string') {
      throw new EachformConfigError(`${label}: ${plural} must be an array of ${kind} names`);
    }
    if (allowed.has(name)) {
      throw new EachformConfigError(`${label}: ${kind} ${name} is listed twice`);
    }
    const primitive = registered.get(name);
    if (!primitive) {
      throw new EachformConfigError(
        `${label}: ${kind} ${name} is not registered (register ${plural} before the slots that use them)`,
      );
    }
    const missing =
      slotPermissions === null
        ? []
        : primitive.permissions.filter((p) => !slotPermissions.includes(p));
    if (missing.length > 0) {
      throw new EachformConfigError(
        `${label}: ${kind} ${name} needs permissions the slot does not require (${missing.join(', ')}); add them to the slot's permissions`,
      );
    }
    allowed.add(name);
  }
  return allowed;
}

/** `EachformServer.slot`. */
export function registerSlot<C extends SchemaSource, THost>(
  state: ServerState,
  name: string,
  options: SlotOptions<C, THost>,
  /** What makes the slot a region or a menu (ADR-0031, ADR-0041), from the slot record. */
  special?: (slot: RegisteredSlot) => Pick<RegisteredSlot, 'region' | 'menu'>,
): void {
  const label = `slot ${name}`;
  assertNew(state.slots, name, label);
  const context = registrationSchema(state, options.context, 'input', 'slot', name, 'context');
  const permissions = [...(options.permissions ?? [])];
  const resources = slotAllowlist(
    label,
    'resource',
    options.resources,
    state.resources,
    permissions,
  );
  const actions = slotAllowlist(label, 'action', options.actions, state.actions, permissions);
  // THost only types the host's own hook; the SDK passes the host object through untouched.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
  const records = slotRecords(label, options.records as SlotRecordOptions<unknown> | undefined);
  const accessClasses = registerAccessClasses(
    label,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as for records
    options.accessClasses as Readonly<Record<string, AccessClassOptions<unknown>>> | undefined,
    contextProperties(context.compiled.json),
  );
  const slot: RegisteredSlot = {
    name,
    version: options.version,
    description: options.description,
    context: context.compiled,
    permissions,
    resources,
    actions,
    records,
    ...(accessClasses.size > 0 ? { accessClasses } : {}),
    catalog: checkCatalogOptions(label, options.catalog),
  };
  const record: RegisteredSlot = special ? { ...slot, ...special(slot) } : slot;
  commitRegistration(
    state,
    label,
    () => state.slots.set(name, record),
    () => state.slots.delete(name),
    context.warnings,
  );
  warmUpSlotValidators();
}

/** `EachformServer.pageSurface`. */
export function registerPageSurface<C extends SchemaSource, THost>(
  state: ServerState,
  name: string,
  options: PageSurfaceOptions<C, THost>,
): void {
  const label = `page surface ${name}`;
  assertNew(state.pageSurfaces, name, label);
  if (typeof options.authorize !== 'function') {
    throw new EachformConfigError(`${label}: authorize must be a function (deny by default)`);
  }
  const navigation = options.navigation;
  if (
    navigation !== undefined &&
    (typeof navigation !== 'object' ||
      navigation === null ||
      typeof navigation.placement !== 'string' ||
      !/^[a-z][A-Za-z0-9]*$/.test(navigation.placement) ||
      typeof navigation.description !== 'string')
  ) {
    throw new EachformConfigError(
      `${label}: navigation must be { placement: 'main', description: '...' }`,
    );
  }
  const context = registrationSchema(
    state,
    options.context,
    'input',
    'pageSurface',
    name,
    'context',
  );
  const permissions = [...(options.permissions ?? [])];
  const resources = slotAllowlist(
    label,
    'resource',
    options.resources,
    state.resources,
    permissions,
  );
  // Granted per installation, so not bound to the surface's own permissions (ADR-0018).
  const actions = slotAllowlist(label, 'action', options.actions, state.actions, null);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as for slots
  const records = slotRecords(label, options.records as SlotRecordOptions<unknown> | undefined);
  const slot: RegisteredSlot = {
    name,
    version: options.version,
    description: options.description,
    context: context.compiled,
    permissions,
    resources,
    actions,
    records,
  };
  const contextFields = contextProperties(context.compiled.json);
  const recordContext = options.recordContext;
  if (recordContext !== undefined && !contextFields.has(recordContext)) {
    throw new EachformConfigError(
      `${label}: recordContext ${recordContext} is not a property of the context schema`,
    );
  }
  const accessClasses = registerAccessClasses(
    label,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- as for records
    options.accessClasses as Readonly<Record<string, AccessClassOptions<unknown>>> | undefined,
    contextFields,
  );
  const record: RegisteredPageSurface = {
    name,
    version: options.version,
    description: options.description,
    context: context.compiled,
    permissions,
    recordContext,
    accessClasses,
    slot,
    navigation: navigation
      ? { placement: navigation.placement, description: navigation.description }
      : undefined,
    // The SDK passes the `host` that `resolveContext` (typed THost) returned.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    authorize: options.authorize as RegisteredPageSurface['authorize'],
    catalog: checkCatalogOptions(label, options.catalog),
  };
  commitRegistration(
    state,
    label,
    () => state.pageSurfaces.set(name, record),
    () => state.pageSurfaces.delete(name),
    context.warnings,
  );
  warmUpSlotValidators();
}

/** `EachformServer.pageContextFrom`. */
export function pageContextFrom(
  state: ServerState,
  surface: string,
  query: URLSearchParams | Readonly<Record<string, string | readonly string[] | undefined>>,
): Record<string, string> {
  const registered = state.pageSurfaces.get(surface);
  if (!registered) return {};
  const context: Record<string, string> = {};
  for (const field of contextProperties(registered.context.json)) {
    const values =
      query instanceof URLSearchParams ? query.getAll(field) : [query[field] ?? []].flat();
    const [value, ...more] = values;
    if (typeof value === 'string' && more.length === 0) context[field] = value;
  }
  return context;
}
