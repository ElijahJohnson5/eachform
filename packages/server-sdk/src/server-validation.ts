import { EachformConfigError } from './errors.ts';
import type { EachformLogger } from './logger.ts';
import type {
  AccessClassOptions,
  RecordOperation,
  RegisteredAccessClass,
  RegisteredSlot,
  SlotRecordOptions,
} from './registry.ts';
import type { StorageAdapter } from './storage/adapter.ts';
import { StorageService } from './storage/feature-store.ts';
import { PATTERNS } from './storage/keys.ts';
import { registerWritableAnchor } from './writable-anchor.ts';

/**
 * Validates a slot's `records` option: an object with an `authorize` function and an optional
 * `collections` allowlist (feature id to distinct collection names). Checked at run time too:
 * plain JavaScript callers get the same errors.
 */
const RECORD_OPERATIONS: ReadonlySet<string> = new Set([
  'read',
  'list',
  'create',
  'update',
  'transition',
]);
const ACCESS_CLASS_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const ENTITY_NAME = /^[a-z][A-Za-z0-9]*$/;
const ROLE_NAME = /^[a-z][a-z0-9_.:-]{0,63}$/;

/** The top-level property names of a (compiled) context schema. */
export function contextProperties(schema: unknown): ReadonlySet<string> {
  if (typeof schema !== 'object' || schema === null) return new Set();
  const properties: unknown = Reflect.get(schema, 'properties');
  if (typeof properties !== 'object' || properties === null) return new Set();
  return new Set(Object.keys(properties));
}

function isOperation(value: unknown): value is RecordOperation {
  return typeof value === 'string' && RECORD_OPERATIONS.has(value);
}

/**
 * Validates a page surface's access classes (ADR-0016): kebab-case names, a description, an
 * anchor entity and (optional) context field of the surface, known operations, roles per known
 * operation, and an `authorize` function.
 */
export function registerAccessClasses(
  label: string,
  classes: Readonly<Record<string, AccessClassOptions<unknown>>> | undefined,
  contextFields: ReadonlySet<string>,
): ReadonlyMap<string, RegisteredAccessClass> {
  const registered = new Map<string, RegisteredAccessClass>();
  if (classes === undefined) return registered;
  const shape: unknown = classes;
  if (typeof shape !== 'object' || shape === null || Array.isArray(shape)) {
    throw new EachformConfigError(`${label}: accessClasses must map class names to options`);
  }
  const entries = Object.entries(classes);
  if (entries.length > 16) throw new EachformConfigError(`${label}: more than 16 access classes`);
  for (const [name, options] of entries) {
    const at = `${label}: access class ${name}`;
    if (!ACCESS_CLASS_NAME.test(name) || name.length > 64) {
      throw new EachformConfigError(`${at}: the name must be kebab-case (e.g. job-anchored)`);
    }
    const value: unknown = options;
    if (typeof value !== 'object' || value === null) {
      throw new EachformConfigError(`${at}: options must be an object`);
    }
    for (const key of Object.keys(options)) {
      if (
        !['description', 'anchor', 'operations', 'roles', 'writable', 'authorize'].includes(key)
      ) {
        throw new EachformConfigError(`${at}: no option ${key}`);
      }
    }
    if (typeof options.description !== 'string' || options.description.length === 0) {
      throw new EachformConfigError(`${at}: description is required`);
    }
    if (typeof options.authorize !== 'function') {
      throw new EachformConfigError(`${at}: authorize must be a function (deny by default)`);
    }
    const anchor: unknown = options.anchor;
    const entity: unknown =
      typeof anchor === 'object' && anchor !== null ? options.anchor.entity : undefined;
    if (typeof entity !== 'string' || !ENTITY_NAME.test(entity) || entity.length > 64) {
      throw new EachformConfigError(`${at}: anchor.entity must be an entity name (e.g. job)`);
    }
    const anchorContext = options.anchor.context;
    if (anchorContext !== undefined && !contextFields.has(anchorContext)) {
      throw new EachformConfigError(
        `${at}: anchor.context ${anchorContext} is not a property of the context schema`,
      );
    }
    const operationList: unknown = options.operations;
    if (
      !Array.isArray(operationList) ||
      operationList.length === 0 ||
      !operationList.every(isOperation) ||
      new Set(operationList).size !== operationList.length
    ) {
      throw new EachformConfigError(
        `${at}: operations must list read, list, create, update and/or transition, each once`,
      );
    }
    const operations = new Set<RecordOperation>(options.operations);
    const roles = new Map<RecordOperation, readonly string[]>();
    for (const [operation, names] of Object.entries(options.roles ?? {})) {
      const list: unknown = names;
      if (
        !isOperation(operation) ||
        !operations.has(operation) ||
        !Array.isArray(list) ||
        list.length === 0 ||
        list.length > 16 ||
        !list.every((role) => typeof role === 'string' && ROLE_NAME.test(role))
      ) {
        throw new EachformConfigError(
          `${at}: roles must map its operations to non-empty lists of role names`,
        );
      }
      roles.set(operation, [...(names ?? [])]);
    }
    registered.set(name, {
      name,
      description: options.description,
      anchor: { entity, context: anchorContext },
      operations,
      roles,
      writable: registerWritableAnchor(at, options.writable, operations),
      authorize: options.authorize,
    });
  }
  return registered;
}

export function slotRecords(
  label: string,
  records: SlotRecordOptions<unknown> | undefined,
): RegisteredSlot['records'] {
  if (records === undefined) return undefined;
  const shape: unknown = records;
  if (typeof shape !== 'object' || shape === null || Array.isArray(shape)) {
    throw new EachformConfigError(`${label}: records must be { authorize, collections? }`);
  }
  const { authorize, collections: allowlist } = records;
  if (typeof authorize !== 'function') {
    throw new EachformConfigError(
      `${label}: records.authorize must be a function (host authorization of each record access)`,
    );
  }
  for (const key of Object.keys(records)) {
    if (key !== 'authorize' && key !== 'collections') {
      throw new EachformConfigError(`${label}: records has no option ${key}`);
    }
  }
  if (allowlist === undefined) return { authorize, collections: undefined };
  const map: unknown = allowlist;
  if (typeof map !== 'object' || map === null || Array.isArray(map)) {
    throw new EachformConfigError(
      `${label}: records.collections must map feature ids to collection names`,
    );
  }
  const pairs = new Set<string>();
  for (const [feature, names] of Object.entries(allowlist)) {
    if (!PATTERNS.feature.test(feature) || feature.length > 64) {
      throw new EachformConfigError(
        `${label}: records.collections: ${feature} is not a feature id`,
      );
    }
    const list: unknown = names;
    if (!Array.isArray(list)) {
      throw new EachformConfigError(
        `${label}: records.collections.${feature} must be an array of collection names`,
      );
    }
    for (const name of list) {
      if (typeof name !== 'string' || !PATTERNS.collection.test(name)) {
        throw new EachformConfigError(
          `${label}: records.collections.${feature} must be an array of collection names`,
        );
      }
      const pair = `${feature}\n${name}`;
      if (pairs.has(pair)) {
        throw new EachformConfigError(
          `${label}: records.collections.${feature} lists ${name} twice`,
        );
      }
      pairs.add(pair);
    }
  }
  return { authorize, collections: pairs };
}

export function createStorage(
  adapter: StorageAdapter | undefined,
  appId: string,
  environment: string,
  logger: Required<EachformLogger>,
): StorageService | undefined {
  if (adapter === undefined) return undefined;
  const methods = adapter as Partial<Record<keyof StorageAdapter, unknown>> | null;
  if (
    typeof methods?.get !== 'function' ||
    typeof methods.commit !== 'function' ||
    typeof methods.scan !== 'function'
  ) {
    throw new EachformConfigError('storage must be a storage adapter (get, commit, scan)');
  }
  return new StorageService({ adapter, scope: { appId, environment }, logger });
}
