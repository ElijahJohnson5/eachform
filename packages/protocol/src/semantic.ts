import {
  checkArtifactDescriptor,
  checkBuildCompleteRequest,
  checkBuildHeartbeatResponse,
  checkBuildLease,
  checkBuildReport,
  checkBuildStatus,
  checkInstallationIndex,
  checkInstallationSnapshot,
  checkInstallationState,
  checkKeyCertificate,
  checkRuntimeAck,
  checkRuntimeHealth,
  checkRuntimeSyncResponse,
  checkSignedEnvelope,
  checkSigningKey,
  checkSourceBundle,
  checkTrustRoot,
} from './checks.ts';
import { ProtocolError } from './errors.ts';
import type { DocumentName } from './generated/schemas.ts';
import { checkChangeFacts } from './semantic-change-facts.ts';
import { checkFieldKinds } from './semantic-field-kinds.ts';
import { has, isObject, object } from './semantic-json.ts';
import { checkContractMenus } from './semantic-menu.ts';
import { checkPageParents, checkWritableAnchors } from './semantic-pages.ts';
import {
  checkNavigationResolution,
  checkPage,
  checkPanels,
  checkSinglePanel,
  optionalObject,
} from './semantic-panels.ts';
import { checkPublishPolicy } from './semantic-publish-policy.ts';
import { checkFeatureRecord, checkUiTree, list } from './semantic-tree.ts';
import { checkProblemSteps, checkResponseSteps } from './sequence.ts';

export {
  DEFAULT_QUERY_LIMIT,
  MAX_BUTTONS,
  MAX_COMPUTATION_DEPTH,
  MAX_CONDITION_DEPTH,
  MAX_FORMS,
  MAX_FORM_FIELDS,
  MAX_LIST_ITEMS,
  MAX_RECORD_BODY_BYTES,
  MAX_RECORD_SOURCES,
  MAX_UI_TREE_BYTES,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_NODES,
} from './semantic-tree.ts';
export { DEFAULT_GROUP_TOP } from './semantic-summary.ts';
export { DEFAULT_COLUMN_LIMIT, MAX_BOARDS } from './semantic-board.ts';

// Cross-reference checks JSON Schema cannot express. Run only on schema-valid values; mirrors
// crates/protocol/src/semantic/.

const BUNDLE_SECTIONS: readonly (readonly [string, readonly string[]])[] = [
  ['slots', ['context']],
  ['resources', ['input', 'output']],
  ['actions', ['input', 'output']],
  ['hooks', ['input']],
  ['components', ['props']],
  // Optional (omitted when empty): checked only when present.
  ['pageSurfaces', ['context']],
];

function checkContractBundle(bundle: unknown): void {
  const schemas = object(bundle, 'schemas');
  const permissions = object(bundle, 'permissions');
  for (const [section, schemaFields] of BUNDLE_SECTIONS) {
    const optional = section === 'pageSurfaces' && !(isObject(bundle) && has(bundle, section));
    for (const [name, primitive] of Object.entries(optional ? {} : object(bundle, section))) {
      const definition = isObject(primitive) ? primitive : {};
      for (const field of schemaFields) {
        const key = definition[field];
        if (!has(schemas, key)) {
          throw new Error(
            `${section}.${name}.${field} references unknown schema \`${String(key)}\``,
          );
        }
      }
      const required = definition['permissions'];
      for (const permission of Array.isArray(required) ? (required as unknown[]) : []) {
        if (!has(permissions, permission)) {
          throw new Error(
            `${section}.${name}.permissions references undeclared permission \`${String(permission)}\``,
          );
        }
      }
    }
  }
  // A region's blocks are declared components (ADR-0031).
  const components = object(bundle, 'components');
  for (const [name, slot] of Object.entries(object(bundle, 'slots'))) {
    const region = isObject(slot) ? slot['region'] : undefined;
    for (const block of list(isObject(region) ? region['blocks'] : undefined)) {
      if (!has(components, block)) {
        throw new Error(
          `slots.${name}.region.blocks names \`${String(block)}\`, which is not a component`,
        );
      }
    }
  }
  // Menus (ADR-0041).
  const surfaces =
    isObject(bundle) && isObject(bundle['pageSurfaces']) ? bundle['pageSurfaces'] : {};
  checkContractMenus(object(bundle, 'slots'), surfaces);
}

function checkFeatureManifest(manifest: unknown): void {
  const requires = object(manifest, 'requires');
  const ui = object(manifest, 'ui');
  const logic = object(manifest, 'logic');
  const pages = isObject(manifest) && isObject(manifest['pages']) ? manifest['pages'] : {};
  if (
    Object.keys(ui).length === 0 &&
    Object.keys(logic).length === 0 &&
    Object.keys(pages).length === 0
  ) {
    throw new Error('a feature needs at least one ui, logic or pages entry');
  }
  for (const [field, section] of [
    ['ui', 'slots'],
    ['logic', 'hooks'],
  ] as const) {
    const required = object(requires, section);
    for (const name of Object.keys(object(manifest, field))) {
      if (!has(required, name)) {
        throw new Error(`${field}.${name} is not listed in requires.${section}`);
      }
    }
  }
  const surfaces = isObject(requires['pageSurfaces']) ? requires['pageSurfaces'] : {};
  const slugs = new Set<unknown>();
  for (const [id, page] of Object.entries(pages)) {
    const definition = isObject(page) ? page : {};
    if (!has(surfaces, definition['surface'])) {
      throw new Error(
        `pages.${id}.surface \`${String(definition['surface'])}\` is not listed in requires.pageSurfaces`,
      );
    }
    if (slugs.has(definition['slug'])) {
      throw new Error(`pages.${id}.slug \`${String(definition['slug'])}\` is used twice`);
    }
    slugs.add(definition['slug']);
  }
  checkPageParents(pages);
}

const CAPABILITY_SCHEMA_ROLES = ['context', 'input', 'output', 'props'] as const;

/**
 * Checks a schema-valid `capability-catalog`: keys are `<kind>:<name>` of their capability,
 * schema references resolve in `schemas`, and relationship targets and diagnostic subjects are
 * capabilities of the catalog.
 */
function checkCapabilityCatalog(catalog: unknown): void {
  const capabilities = object(catalog, 'capabilities');
  const schemas = object(catalog, 'schemas');
  for (const [id, capability] of Object.entries(capabilities)) {
    const definition = isObject(capability) ? capability : {};
    if (id !== `${String(definition['kind'])}:${String(definition['name'])}`) {
      throw new Error(`capabilities.${id} is not keyed by its kind and name`);
    }
    const action = definition['kind'] === 'action';
    const effect = has(definition, 'effect');
    if (effect && !action) {
      throw new Error(`capabilities.${id}.effect: only action capabilities have an effect`);
    }
    if (action && !effect && definition['authorable'] === true) {
      throw new Error(`capabilities.${id} is an authorable action without an effect`);
    }
    if (has(definition, 'menu') && definition['kind'] !== 'slot') {
      throw new Error(`capabilities.${id}.menu: only a slot is a menu (ADR-0041)`);
    }
    const roles = isObject(definition['schemas']) ? definition['schemas'] : {};
    for (const role of CAPABILITY_SCHEMA_ROLES) {
      if (has(roles, role) && !has(schemas, roles[role])) {
        throw new Error(
          `capabilities.${id}.schemas.${role} references unknown schema \`${String(roles[role])}\``,
        );
      }
    }
    for (const [index, relationship] of list(definition['relationships']).entries()) {
      const target = isObject(relationship) ? relationship['target'] : undefined;
      if (target !== undefined && !has(capabilities, target)) {
        throw new Error(
          `capabilities.${id}.relationships[${index}].target \`${JSON.stringify(target)}\` is not a capability`,
        );
      }
    }
  }
  const version = isObject(catalog) ? catalog['catalogVersion'] : undefined;
  const storage = isObject(catalog) ? catalog['storage'] : undefined;
  if ((version === 2) !== isObject(storage)) {
    throw new Error('`storage` is present exactly in catalog version 2');
  }
  const storageSurfaces = isObject(storage) ? object(storage, 'surfaces') : {};
  for (const [surface, support] of Object.entries(storageSurfaces)) {
    // Page surfaces, and slots whose panels list records through access classes.
    if (!has(capabilities, `pageSurface:${surface}`) && !has(capabilities, `slot:${surface}`)) {
      throw new Error(`storage.surfaces.${surface} is not a page surface or slot capability`);
    }
    // Writable anchors (ADR-0039) describe the writes the class allows.
    checkWritableAnchors(surface, support);
  }
  const diagnostics = isObject(catalog) ? catalog['diagnostics'] : undefined;
  for (const [index, diagnostic] of list(diagnostics).entries()) {
    const subject = isObject(diagnostic) ? diagnostic['capability'] : undefined;
    if (!has(capabilities, subject)) {
      throw new Error(
        `diagnostics[${index}].capability \`${String(subject)}\` is not a capability`,
      );
    }
  }
}

function checkLocalInstallationConfig(config: unknown): void {
  const features = object(config, 'features');
  const installations = isObject(config) ? config['installations'] : undefined;
  const seen = new Set<string>();
  for (const [index, installation] of list(installations).entries()) {
    if (!isObject(installation)) continue;
    const feature = installation['feature'];
    if (!has(features, feature)) {
      throw new Error(`installations[${index}].feature \`${String(feature)}\` is not in features`);
    }
    // Both members are pattern-restricted ASCII without spaces, so a space separates them.
    const id = `${String(installation['tenantId'])} ${String(feature)}`;
    if (seen.has(id)) throw new Error(`installations[${index}]: duplicate installation ${id}`);
    seen.add(id);
    const granted = list(installation['collections']);
    for (const collection of Object.keys(optionalObject(installation, 'collectionOperations'))) {
      if (!granted.includes(collection)) {
        throw new Error(
          `installations[${index}].collectionOperations.${collection} is not a granted collection`,
        );
      }
    }
  }
}

/** Field types an index may name. */
const INDEXABLE_TYPES: ReadonlySet<unknown> = new Set(['string', 'integer', 'boolean']);

/**
 * Every `required` entry of a record or field schema, and of the schemas nested in it, names one
 * of its `properties`.
 */
function checkRequiredFields(schema: unknown, path: string): void {
  if (!isObject(schema)) return;
  const properties = isObject(schema['properties']) ? schema['properties'] : undefined;
  const required = schema['required'];
  for (const field of Array.isArray(required) ? (required as unknown[]) : []) {
    if (properties === undefined || !has(properties, field)) {
      throw new Error(`${path}.required: \`${String(field)}\` is not a property`);
    }
  }
  for (const [name, property] of Object.entries(properties ?? {})) {
    checkRequiredFields(property, `${path}.properties.${name}`);
  }
  if (Object.hasOwn(schema, 'items')) checkRequiredFields(schema['items'], `${path}.items`);
}

/**
 * Checks a schema-valid `feature-storage`: `required` names declared properties at every level,
 * and indexes name top-level scalar properties.
 */
function checkFeatureStorage(storage: unknown): void {
  for (const [name, collection] of Object.entries(object(storage, 'collections'))) {
    const record = isObject(collection) ? collection['record'] : undefined;
    checkRequiredFields(record, `collections.${name}.record`);
    checkFieldKinds(record, `collections.${name}.record`);
    const properties = object(record, 'properties');
    const indexes = isObject(collection) ? collection['indexes'] : undefined;
    for (const field of Array.isArray(indexes) ? (indexes as unknown[]) : []) {
      const schema = has(properties, field) ? properties[String(field)] : undefined;
      if (!isObject(schema)) {
        throw new Error(`collections.${name}.indexes: \`${String(field)}\` is not a property`);
      }
      if (!INDEXABLE_TYPES.has(schema['type'])) {
        throw new Error(
          `collections.${name}.indexes: \`${String(field)}\` is a ${String(schema['type'])}, not a string, integer or boolean`,
        );
      }
    }
    const access = isObject(collection) ? collection['access'] : undefined;
    if (isObject(access)) {
      const anchor = access['anchor'];
      const schema = has(properties, anchor) ? properties[String(anchor)] : undefined;
      const required = list(isObject(record) ? record['required'] : undefined);
      if (!isObject(schema) || schema['type'] !== 'string' || !required.includes(anchor)) {
        throw new Error(
          `collections.${name}.access.anchor: \`${String(anchor)}\` is not a required string property`,
        );
      }
    }
  }
}

/**
 * Checks a schema-valid `submit-problem`: `current` exactly with `version_conflict` (409),
 * `errors` only with `invalid_values` (422), `reasons` only with `action_blocked`, and the
 * refreshed panel passes the `slot-response` panel checks.
 */
function checkSubmitProblem(problem: unknown): void {
  const details = isObject(problem) ? problem : {};
  const code = details['code'];
  const status = details['status'];
  const conflict = code === 'version_conflict';
  if (conflict !== Object.hasOwn(details, 'current')) {
    throw new Error('`current` is present exactly with version_conflict');
  }
  if (conflict && status !== 409) throw new Error('version_conflict has status 409');
  if (Object.hasOwn(details, 'errors') && (code !== 'invalid_values' || status !== 422)) {
    throw new Error('`errors` only with invalid_values (422)');
  }
  if (Object.hasOwn(details, 'reasons') && code !== 'action_blocked') {
    throw new Error('`reasons` only with action_blocked');
  }
  checkProblemSteps(details, code);
  checkSinglePanel(problem, 'response');
}

/** A `submit-response`: its panel, and a sequence's steps all succeeded. */
function checkSubmitResponse(response: unknown): void {
  checkResponseSteps(response);
  checkSinglePanel(response, 'response');
}

/**
 * Runs the semantic checks for `name` on a schema-valid value.
 *
 * @throws {ProtocolError} stage `semantic`
 */
export function checkSemantics(name: DocumentName, value: unknown): void {
  try {
    if (name === 'contract-bundle') checkContractBundle(value);
    else if (name === 'feature-manifest') checkFeatureManifest(value);
    else if (name === 'ui-tree') checkUiTree(value);
    else if (name === 'slot-resolution') checkPanels(value, 'resolution');
    else if (name === 'slot-response') checkPanels(value, 'response');
    else if (name === 'local-installation-config') checkLocalInstallationConfig(value);
    else if (name === 'feature-storage') checkFeatureStorage(value);
    else if (name === 'feature-record') checkFeatureRecord(value);
    else if (name === 'submit-response') checkSubmitResponse(value);
    else if (name === 'submit-problem') checkSubmitProblem(value);
    else if (name === 'source-bundle') checkSourceBundle(value);
    else if (name === 'artifact-descriptor') checkArtifactDescriptor(value);
    else if (name === 'build-report') checkBuildReport(value);
    else if (name === 'installation-snapshot') checkInstallationSnapshot(value);
    else if (name === 'installation-index') checkInstallationIndex(value);
    else if (name === 'runtime-ack') checkRuntimeAck(value);
    else if (name === 'runtime-health') checkRuntimeHealth(value);
    else if (name === 'signed-envelope') checkSignedEnvelope(value);
    else if (name === 'key-certificate') checkKeyCertificate(value);
    else if (name === 'trust-root') checkTrustRoot(value);
    else if (name === 'signing-key') checkSigningKey(value);
    else if (name === 'runtime-sync-response') checkRuntimeSyncResponse(value);
    else if (name === 'build-lease') checkBuildLease(value, checkSemantics);
    else if (name === 'build-heartbeat-response') checkBuildHeartbeatResponse(value);
    else if (name === 'build-complete-request') checkBuildCompleteRequest(value, checkSemantics);
    else if (name === 'build-status') checkBuildStatus(value, checkSemantics);
    else if (name === 'installation-state') checkInstallationState(value);
    else if (name === 'navigation-resolution') checkNavigationResolution(value);
    else if (name === 'page-resolution') checkPage(value, 'resolution');
    else if (name === 'page-response') checkPage(value, 'response');
    else if (name === 'capability-catalog') checkCapabilityCatalog(value);
    else if (name === 'change-facts') checkChangeFacts(value);
    else if (name === 'publish-policy') checkPublishPolicy(value);
  } catch (error) {
    throw new ProtocolError('semantic', error instanceof Error ? error.message : String(error));
  }
}
