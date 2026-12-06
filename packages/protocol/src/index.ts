/**
 * Canonical wire types and validation for the eachform protocol.
 *
 * The JSON Schemas in `/protocol/schemas` (draft 2020-12) are the source of truth; types and the
 * schema registry in `./generated` are produced from them by `mise run protocol:generate`. Every
 * inbound document goes through the same four stages as in the Rust crate `eachform-protocol`:
 * limits → parse → schema → semantic (see {@link Stage}).
 */

import { DOCUMENTS } from './generated/schemas.ts';
import type { DocumentName } from './generated/schemas.ts';
import type { DocumentTypes } from './generated/types.ts';
import { checkLimits, parseJson, toBytes } from './json.ts';
import { checkSemantics } from './semantic.ts';
import { validateSchema } from './validate.ts';

export type * from './generated/types.ts';
export type { DocumentName, DocumentSpec, SchemaDocument } from './generated/schemas.ts';
export { DOCUMENT_NAMES, DOCUMENTS, SCHEMA_BASE_URI, SCHEMAS } from './generated/schemas.ts';
export type { Digest } from './canonical.ts';
export type { Issue, IssueCode } from './compat.ts';
export {
  checkCollectionCompatibility,
  checkStorageCompatibility,
  checkTreeStorage,
} from './compat.ts';
export type { KindFieldNode } from './field-kinds.ts';
export {
  FIELD_KIND_KEYWORDS,
  KIND_FIELD_TYPES,
  addedChoices,
  isKindField,
  kindFieldFits,
  orderProblem,
} from './field-kinds.ts';
export {
  DIGEST_PREFIX,
  canonicalBytes,
  canonicalize,
  digestBytes,
  digestJson,
} from './canonical.ts';
export {
  BUILT_MANIFEST_PATH,
  MAX_CERTIFICATE_LIFETIME_DAYS,
  MAX_CERTIFICATE_LIFETIME_SECONDS,
  MAX_PATH_SEGMENTS,
  MAX_SOURCE_BUNDLE_BYTES,
  MAX_SOURCE_FILE_BYTES,
  SOURCE_MANIFEST_PATH,
} from './checks.ts';
export { base64Decode, base64Encode, base64urlDecode, base64urlEncode } from './encoding.ts';
export type { Stage } from './errors.ts';
export { indexHasGuard, indexHasPanel, installationIndexFor } from './installations.ts';
export { checkRegionLayout, isRegionLayout, placedBlocks } from './semantic-region.ts';
export { regionTreeProblems } from './region-tree.ts';
export type { RegionRules } from './region-tree.ts';
export {
  arrangeMenu,
  isMenuTree,
  menuLinks,
  menuProfileOf,
  menuRefKey,
  menuTreeProblems,
} from './menu-tree.ts';
export type {
  ArrangedItem,
  ArrangedLink,
  MenuArrangement,
  MenuCandidate,
  MenuRules,
} from './menu-tree.ts';
export { MAX_MENU_GROUPS, MAX_MENU_NAMES, checkMenuProfile } from './semantic-menu.ts';
export { isPageSlug, pagePath, parsePagePath, samePagePath } from './page-paths.ts';
export { MAX_PAGE_DEPTH, messageFields } from './semantic-pages.ts';
export { formatUtcSeconds, nowUnixSeconds, parseUtcSeconds } from './utc.ts';
export { ProtocolError } from './errors.ts';
export type { AggregateGroup, AggregateResult, MeasureResult } from './aggregate.ts';
export { aggregateRecords } from './aggregate.ts';
export { collectBoards } from './compat-board.ts';
export { movableBoards } from './semantic-board.ts';
export type { SchemaProblem } from './explain.ts';
export { explainSchema } from './explain.ts';
export type { Limits } from './json.ts';
export { checkLimits, parseJson } from './json.ts';
export {
  DEFAULT_COLUMN_LIMIT,
  DEFAULT_GROUP_TOP,
  DEFAULT_QUERY_LIMIT,
  MAX_BOARDS,
  MAX_BUTTONS,
  MAX_COMPUTATION_DEPTH,
  MAX_CONDITION_DEPTH,
  MAX_FORM_FIELDS,
  MAX_FORMS,
  MAX_LIST_ITEMS,
  MAX_RECORD_BODY_BYTES,
  MAX_RECORD_SOURCES,
  MAX_UI_TREE_BYTES,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_NODES,
  checkSemantics,
} from './semantic.ts';
export { validateSchema } from './validate.ts';

/** Protocol major version spoken by this package. */
export const PROTOCOL_VERSION = 1 as const;

export type ProtocolVersion = typeof PROTOCOL_VERSION;

/**
 * Largest single content-addressed blob, in bytes (32 MiB): an artifact file, a build report, a
 * source bundle or an envelope. The schemas' `blobRef.size` maximum is this number.
 */
export const MAX_BLOB_BYTES = 33_554_432 as const;

/**
 * Runs schema and semantic validation on an already-parsed value.
 *
 * @throws {ProtocolError} stage `schema` or `semantic`
 */
export function validateValue<N extends DocumentName>(
  name: N,
  value: unknown,
): asserts value is DocumentTypes[N] {
  validateSchema(name, value);
  checkSemantics(name, value);
}

/**
 * Runs limits → parse → schema → semantic on raw wire input and returns the typed document.
 *
 * @throws {ProtocolError} whose `stage` says which check rejected the input
 */
export function parseDocument<N extends DocumentName>(
  name: N,
  input: Uint8Array | string,
): DocumentTypes[N] {
  const bytes = toBytes(input);
  checkLimits(bytes, DOCUMENTS[name]);
  const value = parseJson(bytes);
  validateValue(name, value);
  return value;
}
