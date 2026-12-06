// The browser bundle carries copies of the protocol limits (importing them would pull Ajv into
// it). This test pins every copy to the canonical schemas, registry and semantic constants.
import {
  DEFAULT_COLUMN_LIMIT,
  DEFAULT_GROUP_TOP,
  DOCUMENTS,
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
  MAX_MENU_GROUPS,
  MAX_MENU_NAMES,
  MAX_UI_TREE_NODES,
  PROTOCOL_VERSION,
  SCHEMA_BASE_URI,
  SCHEMAS,
} from '@eachform/protocol';
import { describe, expect, it } from 'vitest';

import {
  BIND_PATH_PATTERN,
  COLLECTION_NAME_PATTERN,
  COMPUTATION_LIMITS,
  CURRENCY_CODE_PATTERN,
  DATA_BIND_PATH_PATTERN,
  DATA_KEY_PATTERN,
  DIAGNOSTIC_ID_PATTERN,
  ENTITY_NAME_PATTERN,
  FEATURE_ID_PATTERN,
  FIELD_NAME_PATTERN,
  FORM_BIND_PATH_PATTERN,
  IDEMPOTENCY_KEY_PATTERN,
  INPUT_FIELD_PATTERN,
  ITEM_BIND_PATH_PATTERN,
  KIND_LIMITS,
  LIMITS,
  MEASURE_KEY_PATTERN,
  MESSAGE_PATTERN,
  NOW_BIND_PATH,
  OPAQUE_ID_PATTERN,
  OPTION_MEMBER_PATTERN,
  PAGE_SLUG_PATTERN,
  PANEL_ID_PATTERN,
  PRIMITIVE_NAME_PATTERN,
  PROBLEM_CODE_PATTERN,
  PROBLEM_TYPE_PATTERN,
  REASON_CODE_PATTERN,
  RECORD_ID_PATTERN,
  SLOT_BIND_PATH_PATTERN,
  TIMESTAMP_PATTERN,
  TRACE_ID_PATTERN,
  TRIGGER_ID_PATTERN,
  UI_PROTOCOL_VERSION,
} from './protocol.ts';
import { MENU_LIMITS } from './validate-menu.ts';

/** The value at a `/`-separated path inside schema file `file`. */
function at(file: string, path: string): unknown {
  let current: unknown = SCHEMAS.find((schema) => schema.$id === `${SCHEMA_BASE_URI}${file}`);
  for (const segment of path.split('/')) {
    current =
      typeof current === 'object' && current !== null ? Reflect.get(current, segment) : undefined;
  }
  return current;
}

const ui = (path: string): unknown => at('ui-tree.schema.json', path);
const common = (path: string): unknown => at('common.schema.json', `$defs/${path}`);
const response = (path: string): unknown => at('slot-response.schema.json', path);
const submit = (path: string): unknown => at('submit-request.schema.json', path);
const problem = (path: string): unknown => at('submit-problem.schema.json', path);

describe('copied protocol constants', () => {
  it('match the menu profile bounds (ADR-0041)', () => {
    expect(MENU_LIMITS.groups).toBe(MAX_MENU_GROUPS);
    expect(MENU_LIMITS.names).toBe(MAX_MENU_NAMES);
    expect(MENU_LIMITS.items).toBe(common('menuItems/maxItems'));
    expect(MENU_LIMITS.hidden).toBe(common('menuHidden/maxItems'));
    expect(MENU_LIMITS.groupItems).toBe(common('menuGroup/properties/items/maxItems'));
    expect(MENU_LIMITS.label).toBe(common('menuLabel/maxLength'));
  });

  it('match the semantic stage and the protocol version', () => {
    expect(UI_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
    expect(common('protocolMajor/const')).toBe(UI_PROTOCOL_VERSION);
    expect(LIMITS.maxNodes).toBe(MAX_UI_TREE_NODES);
    expect(LIMITS.maxDepth).toBe(MAX_UI_TREE_DEPTH);
    expect(LIMITS.maxConditionDepth).toBe(MAX_CONDITION_DEPTH);
    expect(COMPUTATION_LIMITS.maxDepth).toBe(MAX_COMPUTATION_DEPTH);
    expect(COMPUTATION_LIMITS.maxAddOperands).toBe(
      ui('$defs/addComputation/properties/add/maxItems'),
    );
    expect(NOW_BIND_PATH).toBe(ui('$defs/nowBinding/properties/bind/const'));
    expect(LIMITS.maxTreeBytes).toBe(MAX_UI_TREE_BYTES);
    expect(LIMITS.maxRecordSources).toBe(MAX_RECORD_SOURCES);
    expect(LIMITS.maxForms).toBe(MAX_FORMS);
    expect(LIMITS.maxFormFields).toBe(MAX_FORM_FIELDS);
    expect(LIMITS.maxButtons).toBe(MAX_BUTTONS);
    expect(LIMITS.maxListItems).toBe(MAX_LIST_ITEMS);
    expect(LIMITS.maxRecordBodyBytes).toBe(MAX_RECORD_BODY_BYTES);
  });

  it('match the Phase 2 schema bounds', () => {
    expect(LIMITS.maxFormChildren).toBe(ui('$defs/formNode/properties/children/maxItems'));
    expect(LIMITS.maxSelectOptions).toBe(ui('$defs/selectNode/properties/options/maxItems'));
    expect(LIMITS.maxOptionValueLength).toBe(ui('$defs/optionValue/maxLength'));
    expect(LIMITS.maxInputLength).toBe(ui('$defs/textInputNode/properties/maxLength/maximum'));
    expect(LIMITS.maxInputFields).toBe(ui('$defs/thenAction/properties/input/maxProperties'));
    expect(LIMITS.maxInputFields).toBe(ui('$defs/buttonNode/properties/input/maxProperties'));
    expect(LIMITS.maxIdLength).toBe(common('triggerId/maxLength'));
    expect(LIMITS.maxOpaqueIdLength).toBe(common('opaqueId/maxLength'));
    expect(LIMITS.maxSafeInteger).toBe(common('safeUint/maximum'));
    const variant = '$defs/formSubmission/properties';
    expect(LIMITS.maxSubmittedValues).toBe(submit(`${variant}/values/maxProperties`));
    expect(LIMITS.maxSubmittedStringLength).toBe(submit('$defs/fieldValue/anyOf/0/maxLength'));
    expect(LIMITS.maxFieldErrors).toBe(problem('properties/errors/maxItems'));
    expect(LIMITS.maxBlockReasons).toBe(problem('properties/reasons/maxItems'));
    expect(LIMITS.maxProblemTypeLength).toBe(problem('properties/type/maxLength'));
    // Names are at most 32 characters ({0,31} after the first); record ids at most 64.
    expect(FIELD_NAME_PATTERN.source).toContain(`{0,${LIMITS.maxNameLength - 1}}`);
    expect(COLLECTION_NAME_PATTERN.source).toContain(`{0,${LIMITS.maxNameLength - 1}}`);
    expect(RECORD_ID_PATTERN.source).toContain(`{1,${LIMITS.maxRecordIdLength}}`);
  });

  it('match the submit-request pre-parse limits', () => {
    expect(LIMITS.maxSubmitBytes).toBe(DOCUMENTS['submit-request'].maxBytes);
    expect(LIMITS.maxSubmitDepth).toBe(DOCUMENTS['submit-request'].maxDepth);
  });

  it('match the schema bounds', () => {
    expect(LIMITS.maxStringCodePoints).toBe(common('message/maxLength'));
    expect(LIMITS.maxDataKeys).toBe(ui('properties/data/maxProperties'));
    expect(LIMITS.maxDataKeys).toBe(response('$defs/panel/properties/data/maxProperties'));
    expect(LIMITS.maxInputFields).toBe(
      ui('$defs/dataRequestTemplate/properties/input/maxProperties'),
    );
    expect(LIMITS.maxStackChildren).toBe(ui('$defs/stackNode/properties/children/maxItems'));
    expect(LIMITS.maxKeyValueItems).toBe(ui('$defs/keyValueNode/properties/items/maxItems'));
    expect(LIMITS.maxConditions).toBe(ui('$defs/allCondition/properties/all/maxItems'));
    expect(LIMITS.maxConditions).toBe(ui('$defs/anyCondition/properties/any/maxItems'));
    expect(LIMITS.maxBindLength).toBe(ui('$defs/binding/properties/bind/maxLength'));
    expect(LIMITS.maxBindLength).toBe(ui('$defs/slotBinding/properties/bind/maxLength'));
    for (const name of [common('featureId/maxLength'), common('panelId/maxLength')]) {
      expect(LIMITS.maxIdLength).toBe(name);
    }
    expect(LIMITS.maxIdLength).toBe(ui('$defs/dataKey/maxLength'));
    expect(LIMITS.maxIdLength).toBe(ui('$defs/inputField/maxLength'));
    expect(LIMITS.maxPrimitiveNameLength).toBe(common('primitiveName/maxLength'));
    expect(LIMITS.maxPanels).toBe(response('properties/panels/maxItems'));
  });

  it('match the page tree (slice 4) schema bounds', () => {
    expect(LIMITS.maxQueryLimit).toBe(ui('$defs/queryLimit/maximum'));
    expect(ui('$defs/queryLimit/minimum')).toBe(1);
    expect(LIMITS.maxWhereFields).toBe(
      ui('$defs/recordQuery/properties/query/properties/where/maxProperties'),
    );
    expect(LIMITS.maxSetFields).toBe(ui('$defs/createRecord/properties/set/maxProperties'));
    expect(LIMITS.maxLinkContext).toBe(ui('$defs/linkNode/properties/context/maxProperties'));
    expect(LIMITS.maxSlugLength).toBe(common('pageSlug/maxLength'));
    expect(PAGE_SLUG_PATTERN.source).toBe(common('pageSlug/pattern'));
  });

  it('match the summary (ADR-0036) schema bounds', () => {
    expect(LIMITS.maxMeasures).toBe(ui('$defs/aggregate/maxProperties'));
    expect(ui('$defs/aggregate/minProperties')).toBe(1);
    expect(LIMITS.maxSummaryTiles).toBe(ui('$defs/summaryNode/properties/tiles/maxItems'));
    expect(LIMITS.maxSummaryGroups).toBe(ui('$defs/summaryNode/properties/groups/maxItems'));
    expect(LIMITS.maxGroupTop).toBe(ui('$defs/measure/properties/top/maximum'));
    expect(LIMITS.defaultGroupTop).toBe(DEFAULT_GROUP_TOP);
    const options = '$defs/summaryGroup/properties/options';
    expect(LIMITS.maxGroupOptions).toBe(ui(`${options}/maxProperties`));
    expect(LIMITS.maxGroupOptionKeyLength).toBe(ui(`${options}/propertyNames/maxLength`));
    expect(LIMITS.maxWhereFields).toBe(ui('$defs/measure/properties/where/maxProperties'));
    expect(LIMITS.maxLinkContext).toBe(ui('$defs/summaryLink/properties/context/maxProperties'));
    expect(MEASURE_KEY_PATTERN.source).toBe(ui('$defs/measureKey/pattern'));
    expect(CURRENCY_CODE_PATTERN.source).toBe(common('currencyCode/pattern'));
  });

  it('match the board (ADR-0038) schema bounds', () => {
    const board = '$defs/boardNode/properties';
    expect(LIMITS.maxBoards).toBe(MAX_BOARDS);
    expect(LIMITS.defaultColumnLimit).toBe(DEFAULT_COLUMN_LIMIT);
    expect(LIMITS.maxBoardColumns).toBe(ui(`${board}/columns/maxItems`));
    expect(LIMITS.maxBoardMoves).toBe(ui(`${board}/moves/maxItems`));
    expect(LIMITS.maxBoardMoves).toBe(ui('$defs/boardMove/properties/from/maxItems'));
    expect(LIMITS.maxBoardFields).toBe(ui(`${board}/fields/maxItems`));
    expect(LIMITS.maxBoardLinks).toBe(ui(`${board}/links/maxItems`));
    expect(LIMITS.maxColumnLimit).toBe(ui(`${board}/columnLimit/maximum`));
    expect(LIMITS.maxLinkContext).toBe(ui('$defs/boardLink/properties/context/maxProperties'));
  });

  it('match the slot-response pre-parse limits', () => {
    expect(LIMITS.maxResponseBytes).toBe(DOCUMENTS['slot-response'].maxBytes);
    expect(LIMITS.maxResponseDepth).toBe(DOCUMENTS['slot-response'].maxDepth);
  });

  it('use the schema patterns verbatim', () => {
    expect(BIND_PATH_PATTERN.source).toBe(ui('$defs/binding/properties/bind/pattern'));
    expect(SLOT_BIND_PATH_PATTERN.source).toBe(ui('$defs/slotBinding/properties/bind/pattern'));
    expect(DATA_KEY_PATTERN.source).toBe(ui('$defs/dataKey/pattern'));
    expect(INPUT_FIELD_PATTERN.source).toBe(ui('$defs/inputField/pattern'));
    expect(MESSAGE_PATTERN.source).toBe(common('message/pattern'));
    expect(FEATURE_ID_PATTERN.source).toBe(common('featureId/pattern'));
    expect(PANEL_ID_PATTERN.source).toBe(common('panelId/pattern'));
    expect(DIAGNOSTIC_ID_PATTERN.source).toBe(common('diagnosticId/pattern'));
    expect(PRIMITIVE_NAME_PATTERN.source).toBe(common('primitiveName/pattern'));
    expect(FIELD_NAME_PATTERN.source).toBe(common('fieldName/pattern'));
    expect(COLLECTION_NAME_PATTERN.source).toBe(common('collectionName/pattern'));
    expect(RECORD_ID_PATTERN.source).toBe(common('recordId/pattern'));
    expect(TRIGGER_ID_PATTERN.source).toBe(common('triggerId/pattern'));
    expect(IDEMPOTENCY_KEY_PATTERN.source).toBe(common('idempotencyKey/pattern'));
    expect(TIMESTAMP_PATTERN.source).toBe(common('timestamp/pattern'));
    expect(OPAQUE_ID_PATTERN.source).toBe(common('opaqueId/pattern'));
    expect(TRACE_ID_PATTERN.source).toBe(common('traceId/pattern'));
    expect(REASON_CODE_PATTERN.source).toBe(common('reasonCode/pattern'));
    expect(ITEM_BIND_PATH_PATTERN.source).toBe(ui('$defs/itemBinding/properties/bind/pattern'));
    expect(FORM_BIND_PATH_PATTERN.source).toBe(ui('$defs/formBinding/properties/bind/pattern'));
    expect(MESSAGE_PATTERN.source).toBe(ui('$defs/optionValue/pattern'));
    expect(PROBLEM_CODE_PATTERN.source).toBe(problem('$defs/problemCode/pattern'));
    expect(PROBLEM_TYPE_PATTERN.source).toBe(problem('properties/type/pattern'));
  });

  it('match the field kind (ADR-0035) schema bounds and patterns', () => {
    expect(KIND_LIMITS.maxTextAreaLength).toBe(
      ui('$defs/textAreaNode/properties/maxLength/maximum'),
    );
    expect(KIND_LIMITS.maxEntityNameLength).toBe(ui('$defs/entityName/maxLength'));
    expect(KIND_LIMITS.maxEntityNameLength).toBe(
      ui('$defs/referenceOptions/properties/value/maxLength'),
    );
    expect(DATA_BIND_PATH_PATTERN.source).toBe(ui('$defs/dataBinding/properties/bind/pattern'));
    expect(ENTITY_NAME_PATTERN.source).toBe(ui('$defs/entityName/pattern'));
    expect(OPTION_MEMBER_PATTERN.source).toBe(
      ui('$defs/referenceOptions/properties/label/pattern'),
    );
    expect(OPTION_MEMBER_PATTERN.source).toBe(
      ui('$defs/referenceOptions/properties/value/pattern'),
    );
    expect(LIMITS.maxSafeInteger).toBe(ui('$defs/minorUnits/maximum'));
  });
});
