/**
 * SDK-internal: the registration paths of `EachformServer` (resources, actions, hooks,
 * components) and the shared steps every registration goes through (duplicate check, schema
 * compilation, validate-and-roll-back commit).
 */
import { ProtocolError, validateValue } from '@eachform/protocol';

import { DEFAULT_ACTION_TIMEOUT_MS, MAX_ACTION_TIMEOUT_MS, invokeAction } from './actions.ts';
import { checkCatalogOptions } from './catalog-options.ts';
import { newTraceId } from './context.ts';
import { buildBundle } from './contract.ts';
import { EachformConfigError } from './errors.ts';
import { warmUpGuardValidators } from './guard.ts';
import type {
  ActionCallArgs,
  ActionOptions,
  ActionRunArgs,
  ComponentOptions,
  HookOptions,
  RegisteredAction,
  RegisteredComponent,
  RegisteredHook,
  RegisteredResource,
  RegistrationWarning,
  ResolveArgs,
  ResourceCallArgs,
  ResourceOptions,
} from './registry.ts';
import { SchemaError, compileSchema } from './schema.ts';
import type { CompiledSchema, InferValue, SchemaSource } from './schema.ts';
import type { ActionHandle } from './server-options.ts';
import { actionDependencies, contractSources } from './server-state.ts';
import type { ServerState } from './server-state.ts';
import type { SchemaDirection } from './zod.ts';

/** Host error codes for guard errors (`hook(name, { errorCodes })`). */
const ERROR_CODE = /^[a-z][a-z0-9_.]{0,63}$/;

export function assertNew(map: ReadonlyMap<string, unknown>, name: string, label: string): void {
  if (map.has(name)) throw new EachformConfigError(`${label} is already registered`);
}

export function registrationSchema(
  state: ServerState,
  source: SchemaSource,
  direction: SchemaDirection,
  kind: RegistrationWarning['kind'],
  name: string,
  field: string,
): { compiled: CompiledSchema; warnings: RegistrationWarning[] } {
  let compiled: CompiledSchema;
  try {
    compiled = compileSchema(source, direction, `${kind} ${name} ${field}`);
  } catch (error) {
    if (error instanceof SchemaError) throw new EachformConfigError(error.message);
    throw error;
  }
  const warnings = compiled.warnings.map((warning): RegistrationWarning => ({
    kind,
    name,
    field,
    ...warning,
  }));
  if (state.strictSchemas && warnings.length > 0) {
    const list = warnings.map((warning) => `${warning.path || '/'} ${warning.code}`).join(', ');
    throw new EachformConfigError(
      `${kind} ${name} ${field}: unsupported schema constructs (${list})`,
    );
  }
  return { compiled, warnings };
}

/**
 * Applies a registration, validates the whole resulting bundle against the protocol schema and
 * semantics (names, versions, descriptions, permissions, embedded schemas), and rolls back on
 * failure. Registration errors surface at startup, not at the first export.
 */
export function commitRegistration(
  state: ServerState,
  label: string,
  apply: () => void,
  rollback: () => void,
  warnings: readonly RegistrationWarning[] = [],
): void {
  apply();
  try {
    validateValue('contract-bundle', buildBundle(contractSources(state)));
  } catch (error) {
    rollback();
    if (error instanceof ProtocolError) throw new EachformConfigError(`${label}: ${error.message}`);
    throw error;
  }
  for (const warning of warnings) {
    state.warnings.push(warning);
    state.logger.warn('eachform.schema.warning', {
      kind: warning.kind,
      name: warning.name,
      field: warning.field,
      code: warning.code,
      path: warning.path,
      message: warning.message,
    });
  }
}

/** `EachformServer.resource`. */
export function registerResource<I extends SchemaSource, O extends SchemaSource, THost, A>(
  state: ServerState,
  name: string,
  options: ResourceOptions<I, O, THost, A>,
): void {
  const label = `resource ${name}`;
  assertNew(state.resources, name, label);
  if (typeof options.authorize !== 'function' || typeof options.resolve !== 'function') {
    throw new EachformConfigError(`${label}: authorize and resolve must be functions`);
  }
  const input = registrationSchema(state, options.input, 'input', 'resource', name, 'input');
  const output = registrationSchema(state, options.output, 'output', 'resource', name, 'output');
  const record: RegisteredResource = {
    name,
    version: options.version,
    description: options.description,
    input: input.compiled,
    output: output.compiled,
    permissions: [...(options.permissions ?? [])],
    // The SDK validates `input` against the input schema before calling either function (what
    // the InferValue<I> parameter type promises), passes the `host` that `resolveContext`
    // (typed THost) returned, and passes `authorized` only from a grant `authorize` returned.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    authorize: options.authorize as (args: ResourceCallArgs<unknown, unknown>) => unknown,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    resolve: options.resolve as (args: ResolveArgs<unknown, unknown, unknown>) => unknown,
    catalog: checkCatalogOptions(label, options.catalog),
  };
  commitRegistration(
    state,
    label,
    () => state.resources.set(name, record),
    () => state.resources.delete(name),
    [...input.warnings, ...output.warnings],
  );
}

/** `EachformServer.action`. */
export function registerAction<I extends SchemaSource, O extends SchemaSource, THost, A>(
  state: ServerState,
  name: string,
  options: ActionOptions<I, O, THost, A>,
): ActionHandle<InferValue<I>, InferValue<O>, THost> {
  const label = `action ${name}`;
  assertNew(state.actions, name, label);
  if (typeof options.authorize !== 'function' || typeof options.run !== 'function') {
    throw new EachformConfigError(`${label}: authorize and run must be functions`);
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_ACTION_TIMEOUT_MS) {
    throw new EachformConfigError(
      `${label}: timeoutMs must be an integer from 1 to ${MAX_ACTION_TIMEOUT_MS}`,
    );
  }
  const input = registrationSchema(state, options.input, 'input', 'action', name, 'input');
  const output = registrationSchema(state, options.output, 'output', 'action', name, 'output');
  const record: RegisteredAction = {
    name,
    version: options.version,
    description: options.description,
    input: input.compiled,
    output: output.compiled,
    permissions: [...(options.permissions ?? [])],
    // The SDK validates `input` against the input schema before calling either function, passes
    // the `host` that `resolveContext` (typed THost) returned, and passes `authorized` only
    // from a grant `authorize` returned (as for resources).
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    authorize: options.authorize as (args: ActionCallArgs<unknown, unknown>) => unknown,
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
    run: options.run as (args: ActionRunArgs<unknown, unknown, unknown>) => unknown,
    timeoutMs,
    catalog: checkCatalogOptions(label, options.catalog),
  };
  commitRegistration(
    state,
    label,
    () => state.actions.set(name, record),
    () => state.actions.delete(name),
    [...input.warnings, ...output.warnings],
  );
  if ((!state.onAudit || !state.storage) && !state.warnedActionsNotCallable) {
    state.warnedActionsNotCallable = true;
    state.logger.warn('eachform.action.not_callable', {
      action: name,
      detail: `createEachformServer({ ${state.onAudit ? 'storage' : 'onAudit'} }) is not configured: every call of this action fails closed`,
    });
  }
  return {
    name,
    version: options.version,
    invoke: async (value, invokeOptions) => {
      const result = await invokeAction(actionDependencies(state), name, value, {
        context: invokeOptions.context,
        host: invokeOptions.host,
        idempotencyKey: invokeOptions.idempotencyKey,
        traceId: invokeOptions.traceId ?? newTraceId(),
      });
      // Validated against the output schema (what InferValue<O> promises).
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see above
      return result as InferValue<O>;
    },
  };
}

/**
 * `EachformServer.hook`, up to the returned handle (which the server builds on its own
 * `evaluateGuard` and `assertAllowed`).
 */
export function registerHook<I extends SchemaSource>(
  state: ServerState,
  name: string,
  options: HookOptions<I>,
): void {
  const label = `hook ${name}`;
  assertNew(state.hooks, name, label);
  const input = registrationSchema(state, options.input, 'output', 'hook', name, 'input');
  // Checked here (the bundle schema checks them too) so misuse fails with a precise message.
  if ((options.mode as string) !== 'guard') {
    throw new EachformConfigError(`${label}: mode must be 'guard'`);
  }
  if ((options.failurePolicy as string) !== 'deny') {
    throw new EachformConfigError(`${label}: failurePolicy must be 'deny'`);
  }
  if (!Number.isInteger(options.deadlineMs) || options.deadlineMs < 1 || options.deadlineMs > 100) {
    throw new EachformConfigError(`${label}: deadlineMs must be an integer from 1 to 100`);
  }
  const errorCodes = {
    denied: options.errorCodes?.denied ?? 'guard_denied',
    unavailable: options.errorCodes?.unavailable ?? 'guard_unavailable',
  };
  for (const code of Object.values(errorCodes)) {
    if (typeof code !== 'string' || !ERROR_CODE.test(code)) {
      throw new EachformConfigError(`${label}: errorCodes must match ${ERROR_CODE.source}`);
    }
  }
  const record: RegisteredHook = {
    name,
    version: options.version,
    description: options.description,
    input: input.compiled,
    deadlineMs: options.deadlineMs,
    errorCodes,
    catalog: checkCatalogOptions(label, options.catalog),
  };
  commitRegistration(
    state,
    label,
    () => state.hooks.set(name, record),
    () => state.hooks.delete(name),
    input.warnings,
  );
  warmUpGuardValidators();
}

/** A component from `createEachformServer({ components })`. */
/** A catalog label: 1-64 characters of plain text. */
export function componentLabel(label: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 64) {
    throw new EachformConfigError(`${label}: label must be 1-64 characters`);
  }
  return value;
}

export function registerComponent(
  state: ServerState,
  name: string,
  options: ComponentOptions,
): void {
  const label = `component ${name}`;
  assertNew(state.components, name, label);
  const props = registrationSchema(state, options.props, 'input', 'component', name, 'props');
  const record: RegisteredComponent = {
    name,
    version: options.version,
    description: options.description,
    label: componentLabel(label, options.label),
    props: props.compiled,
    catalog: checkCatalogOptions(label, options.catalog),
  };
  commitRegistration(
    state,
    label,
    () => state.components.set(name, record),
    () => state.components.delete(name),
    props.warnings,
  );
}
