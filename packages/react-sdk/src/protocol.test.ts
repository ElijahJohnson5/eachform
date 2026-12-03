// The browser bundle carries copies of the protocol limits (importing them would pull Ajv into
// it). This test pins every copy to the canonical schemas, registry and semantic constants.
import {
  DOCUMENTS,
  MAX_CONDITION_DEPTH,
  MAX_UI_TREE_BYTES,
  MAX_UI_TREE_DEPTH,
  MAX_UI_TREE_NODES,
  PROTOCOL_VERSION,
  SCHEMA_BASE_URI,
  SCHEMAS,
} from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';

import {
  BIND_PATH_PATTERN,
  DATA_KEY_PATTERN,
  DIAGNOSTIC_ID_PATTERN,
  FEATURE_ID_PATTERN,
  INPUT_FIELD_PATTERN,
  LIMITS,
  MESSAGE_PATTERN,
  PANEL_ID_PATTERN,
  PRIMITIVE_NAME_PATTERN,
  SLOT_BIND_PATH_PATTERN,
  UI_PROTOCOL_VERSION,
} from './protocol.ts';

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

describe('copied protocol constants', () => {
  it('match the semantic stage and the protocol version', () => {
    expect(UI_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
    expect(common('protocolMajor/const')).toBe(UI_PROTOCOL_VERSION);
    expect(LIMITS.maxNodes).toBe(MAX_UI_TREE_NODES);
    expect(LIMITS.maxDepth).toBe(MAX_UI_TREE_DEPTH);
    expect(LIMITS.maxConditionDepth).toBe(MAX_CONDITION_DEPTH);
    expect(LIMITS.maxTreeBytes).toBe(MAX_UI_TREE_BYTES);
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
  });
});
