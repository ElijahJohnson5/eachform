/**
 * Preview of a feature's UI trees with the shared `@eachform/react` renderer (spec §6: prefer
 * the production renderer), against synthetic fixture data and a **simulated** browser client.
 *
 * The client never touches the network: `fetchSlot` answers from the fixtures, and form submits
 * and button presses are recorded as the record write and host action call that *would* happen,
 * resolved the way the host SDK resolves them (protocol/README.md, "Submitting"). A saved form
 * updates the in-memory fixture record, so the panel shows what a user would see next. No host
 * is ever called and no live data is read.
 */

import { validatePanel } from '@eachform/react';
import type {
  EachformBrowserClient,
  ButtonPressSubmission,
  FormSubmission,
  JsonObject,
  JsonValue,
  SubmitOutcome,
  UiNode,
  UiTree,
} from '@eachform/react';

/** The synthetic data one panel renders with. */
export interface PanelFixture {
  /** The slot context (what the host page would pass to `FeatureSlot`). */
  slotContext: JsonObject;
  /** By data key: a resource's output object, or a record source's `feature-record` or `null`. */
  data: Record<string, JsonValue>;
}

/** What a submit or button press would have done against a real host. */
export interface SimulatedCall {
  readonly trigger: { readonly kind: 'form' | 'button'; readonly id: string };
  readonly record?: {
    readonly collection: string;
    readonly id: JsonValue;
    readonly expectedVersion: number | null | undefined;
    readonly values: JsonObject;
  };
  readonly action?: { readonly name: string; readonly input: JsonObject };
}

export interface PreviewPanelSpec {
  readonly feature: string;
  readonly panelId: string;
  readonly slot: string;
  readonly tree: UiTree;
}

/** Diagnostic id of preview panels (any 32 hex digits; it is shown in fallbacks only). */
const PREVIEW_DIAGNOSTIC_ID = '0'.repeat(32);
const IDEMPOTENCY_KEY = 'f'.repeat(32);
const PREVIEW_ACTOR = 'preview';

/** A kebab-case panel id from a UI file path (`ui/inspection-panel.json` → `inspection-panel`). */
export function panelIdOf(path: string): string {
  // As the runtime derives it: the file name up to its first dot.
  const name = path.split('/').at(-1) ?? path;
  return name.split('.')[0] ?? name;
}

/** The slot panel the renderer validates and renders: the tree plus fixture data. */
export function slotPanel(spec: PreviewPanelSpec, fixture: PanelFixture): unknown {
  return {
    feature: spec.feature,
    panelId: spec.panelId,
    diagnosticId: PREVIEW_DIAGNOSTIC_ID,
    tree: spec.tree,
    data: fixture.data,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a value is plain JSON (bounded depth), so it can stand in for fixture data. */
export function isJson(value: unknown, depth = 0): value is JsonValue {
  if (depth > 32) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => isJson(item, depth + 1));
  return isObject(value) && Object.values(value).every((item) => isJson(item, depth + 1));
}

function isJsonObject(value: unknown): value is JsonObject {
  return isObject(value) && isJson(value);
}

function json(value: unknown): JsonValue {
  return isJson(value) ? value : null;
}

/** Reads `a.b.c` from an object by own members only, `null` when missing. */
function lookup(root: unknown, path: readonly string[]): JsonValue {
  let current: unknown = root;
  for (const segment of path) {
    if (!isObject(current) || !Object.hasOwn(current, segment)) return null;
    current = current[segment];
  }
  return json(current);
}

interface Scope {
  readonly slot: JsonObject;
  readonly data: Record<string, JsonValue>;
  readonly form?: JsonObject;
}

/** Resolves a literal or a `slot.*` / `data.*` / `form.*` binding as the host SDK would. */
export function resolveValue(value: unknown, scope: Scope): JsonValue {
  if (!isObject(value) || typeof value['bind'] !== 'string') return json(value);
  const [root, ...path] = value['bind'].split('.');
  switch (root) {
    case 'slot':
      return lookup(scope.slot, path);
    case 'data':
      return lookup(scope.data, path);
    case 'form':
      return scope.form === undefined ? null : lookup(scope.form, path);
    default:
      return null;
  }
}

function resolveInput(input: unknown, scope: Scope): JsonObject {
  const out: Record<string, JsonValue> = {};
  if (!isObject(input)) return out;
  for (const [key, value] of Object.entries(input)) out[key] = resolveValue(value, scope);
  return out;
}

/** Finds the form or button with `id` in a tree. */
export function findTrigger(node: UiNode, kind: 'form' | 'button', id: string): UiNode | null {
  if (node.type === kind && 'id' in node && node.id === id) return node;
  const children: UiNode[] = [];
  if ('children' in node && Array.isArray(node.children)) children.push(...node.children);
  if (node.type === 'when') {
    children.push(node.then);
    if (node.else !== undefined) children.push(node.else);
  }
  if (node.type === 'list') children.push(node.item);
  for (const child of children) {
    const found = findTrigger(child, kind, id);
    if (found !== null) return found;
  }
  return null;
}

export interface SimulatedClientOptions {
  readonly panels: readonly PreviewPanelSpec[];
  /** Current fixtures by panel id; read on every slot fetch. */
  readonly fixtures: () => Readonly<Record<string, PanelFixture>>;
  /** Called with every simulated call, after the fixture record was updated. */
  readonly onCall: (call: SimulatedCall) => void;
  /** Stores a fixture record a simulated form save wrote. */
  readonly saveRecord: (panelId: string, dataKey: string, record: JsonObject) => void;
}

/**
 * A browser client for `EachformProvider` that answers from fixtures and simulates submits. It
 * has no endpoint and never calls `fetch`.
 */
export function createSimulatedClient(options: SimulatedClientOptions): EachformBrowserClient {
  const specOf = (panelId: string): PreviewPanelSpec | undefined =>
    options.panels.find((panel) => panel.panelId === panelId);

  const refreshed = (spec: PreviewPanelSpec): SubmitOutcome => {
    const fixture = options.fixtures()[spec.panelId];
    const result = fixture === undefined ? null : validatePanel(slotPanel(spec, fixture));
    return {
      kind: 'ok',
      panel: result !== null && result.ok ? result.value : null,
      idempotencyKey: IDEMPOTENCY_KEY,
    };
  };

  return {
    fetchSlot(request) {
      const fixtures = options.fixtures();
      const panels = options.panels
        .filter((spec) => spec.slot === request.slot && fixtures[spec.panelId] !== undefined)
        .map((spec) => slotPanel(spec, fixtures[spec.panelId]));
      return Promise.resolve({ panels });
    },

    submitForm(submission: FormSubmission) {
      const spec = specOf(submission.panelId);
      const fixture = options.fixtures()[submission.panelId];
      if (spec === undefined || fixture === undefined) return Promise.resolve(rejected());
      const form = findTrigger(spec.tree.root, 'form', submission.formId);
      if (form === null || form.type !== 'form') return Promise.resolve(rejected());
      const scope: Scope = {
        slot: submission.slotContext,
        data: fixture.data,
        form: submission.values,
      };

      let record: SimulatedCall['record'];
      const save = form.submit.saveRecord;
      if (save !== undefined) {
        const id = resolveValue(save.id, scope);
        record = {
          collection: save.collection,
          id,
          expectedVersion: submission.expectedVersion,
          values: submission.values,
        };
        const dataKey = Object.entries(spec.tree.data ?? {}).find(
          ([, source]) =>
            isObject(source) &&
            isObject(source['record']) &&
            JSON.stringify(source['record']) === JSON.stringify(save),
        )?.[0];
        if (dataKey !== undefined && typeof id === 'string') {
          const previous = fixture.data[dataKey];
          const now = new Date().toISOString();
          const version =
            isObject(previous) && typeof previous['version'] === 'number' ? previous['version'] : 0;
          options.saveRecord(spec.panelId, dataKey, {
            id,
            version: version + 1,
            createdAt:
              isObject(previous) && typeof previous['createdAt'] === 'string'
                ? previous['createdAt']
                : now,
            updatedAt: now,
            updatedBy: PREVIEW_ACTOR,
            body: submission.values,
          });
        }
      }
      const then = form.submit.thenAction;
      const action =
        then === undefined
          ? undefined
          : { name: then.name, input: resolveInput(then.input, scope) };
      options.onCall({
        trigger: { kind: 'form', id: submission.formId },
        ...(record === undefined ? {} : { record }),
        ...(action === undefined ? {} : { action }),
      });
      return Promise.resolve(refreshed(spec));
    },

    pressButton(press: ButtonPressSubmission) {
      const spec = specOf(press.panelId);
      const fixture = options.fixtures()[press.panelId];
      if (spec === undefined || fixture === undefined) return Promise.resolve(rejected());
      const button = findTrigger(spec.tree.root, 'button', press.buttonId);
      if (button === null || button.type !== 'button') return Promise.resolve(rejected());
      const scope: Scope = { slot: press.slotContext, data: fixture.data };
      options.onCall({
        trigger: { kind: 'button', id: press.buttonId },
        action: { name: button.action, input: resolveInput(button.input, scope) },
      });
      return Promise.resolve(refreshed(spec));
    },
  };
}

function rejected(): SubmitOutcome {
  return {
    kind: 'rejected',
    idempotencyKey: IDEMPOTENCY_KEY,
    problem: { status: 404, detail: 'Not part of this preview.', fieldErrors: [], reasons: [] },
  };
}

// --- Default fixtures ------------------------------------------------------------------------

type Schema = Record<string, unknown>;

/**
 * An example value for a JSON Schema (the contract's 2020-12 subset): `const`, the first
 * `enum` value, or a placeholder per type, recursing into required properties. Bounded depth.
 */
export function exampleOf(schema: unknown, root: unknown = schema, depth = 0): JsonValue {
  if (!isObject(schema) || depth > 8) return null;
  if (
    typeof schema['$ref'] === 'string' &&
    schema['$ref'].startsWith('#/$defs/') &&
    isObject(root)
  ) {
    const defs = root['$defs'];
    const name = schema['$ref'].slice('#/$defs/'.length);
    return isObject(defs) ? exampleOf(defs[name], root, depth + 1) : null;
  }
  if ('const' in schema) return json(schema['const']);
  if (Array.isArray(schema['enum']) && schema['enum'].length > 0) return json(schema['enum'][0]);
  const type = Array.isArray(schema['type']) ? schema['type'][0] : schema['type'];
  switch (type) {
    case 'object': {
      const out: Record<string, JsonValue> = {};
      const properties = isObject(schema['properties']) ? schema['properties'] : {};
      for (const [name, property] of Object.entries(properties)) {
        out[name] = exampleOf(property, root, depth + 1);
      }
      return out;
    }
    case 'array':
      return [];
    case 'string': {
      const min = typeof schema['minLength'] === 'number' ? schema['minLength'] : 0;
      return min > 7 ? 'x'.repeat(min) : 'example';
    }
    case 'integer':
    case 'number':
      return typeof schema['minimum'] === 'number' ? schema['minimum'] : 0;
    case 'boolean':
      return false;
    default:
      return null;
  }
}

/** The contract parts default fixtures are built from. */
export interface FixtureContract {
  readonly slots: Record<string, { context?: string }>;
  readonly resources: Record<string, { output?: string }>;
  readonly schemas: Record<string, Schema>;
}

/** A fixture for a tree: resource outputs from the contract's schemas, records `null`. */
export function defaultFixture(
  tree: UiTree,
  slot: string,
  contract: FixtureContract | null,
): PanelFixture {
  const schemaOf = (key: string | undefined): Schema | undefined =>
    key === undefined ? undefined : contract?.schemas[key];
  const contextSchema = schemaOf(contract?.slots[slot]?.context);
  const context = contextSchema === undefined ? {} : exampleOf(contextSchema);
  const data: Record<string, JsonValue> = {};
  for (const [key, source] of Object.entries(tree.data ?? {})) {
    if (source === undefined) continue;
    if ('resource' in source) {
      const output = schemaOf(contract?.resources[source.resource]?.output);
      const example = output === undefined ? {} : exampleOf(output);
      data[key] = isObject(example) ? example : {};
    } else {
      data[key] = null;
    }
  }
  return { slotContext: isJsonObject(context) ? context : {}, data };
}

/** A UI case of a draft's `tests/acceptance.json`. */
export interface AcceptanceUiCase {
  readonly name: string;
  readonly slot: string;
  readonly slotContext: JsonObject;
  /** The panel id the build worker expects for the slot, `null` for none. */
  readonly expectPanel: string | null | undefined;
  /** Resource and record data, when the case carries any (a preview-only extension). */
  readonly data: Record<string, JsonValue> | undefined;
}

/**
 * The UI cases of a draft's `tests/acceptance.json` (the build worker's format:
 * `{"protocol": 1, "ui": [{"name", "slot", "slotContext", "expect": {"panel"}}]}`). They carry
 * the slot context; the preview fills resource data from the contract's schemas unless a case
 * also has a `data` object. Anything malformed is ignored: the build validates the file.
 */
export function acceptanceFixtures(acceptance: unknown): AcceptanceUiCase[] {
  if (!isObject(acceptance) || !Array.isArray(acceptance['ui'])) return [];
  const out: AcceptanceUiCase[] = [];
  acceptance['ui'].forEach((entry: unknown, index: number) => {
    if (!isObject(entry) || typeof entry['slot'] !== 'string') return;
    const expected = isObject(entry['expect']) ? entry['expect']['panel'] : undefined;
    out.push({
      name: typeof entry['name'] === 'string' ? entry['name'] : `case ${index + 1}`,
      slot: entry['slot'],
      slotContext: isJsonObject(entry['slotContext']) ? entry['slotContext'] : {},
      expectPanel: typeof expected === 'string' || expected === null ? expected : undefined,
      data: isJsonObject(entry['data']) ? entry['data'] : undefined,
    });
  });
  return out;
}

/**
 * The fixtures simulated clients read while a submit runs. A plain object (not React state):
 * a simulated form save writes its record here synchronously, so the refreshed panel the client
 * answers with already shows it.
 */
export class FixtureStore {
  #fixtures: Record<string, PanelFixture>;

  constructor(fixtures: Record<string, PanelFixture>) {
    this.#fixtures = fixtures;
  }

  get(): Readonly<Record<string, PanelFixture>> {
    return this.#fixtures;
  }

  replace(fixtures: Record<string, PanelFixture>): void {
    this.#fixtures = fixtures;
  }

  /** Stores a record a simulated save wrote; returns the fixtures after it. */
  saveRecord(
    panelId: string,
    dataKey: string,
    record: JsonObject,
  ): Readonly<Record<string, PanelFixture>> {
    const fixture = this.#fixtures[panelId];
    if (fixture !== undefined) {
      this.#fixtures = {
        ...this.#fixtures,
        [panelId]: { ...fixture, data: { ...fixture.data, [dataKey]: record } },
      };
    }
    return this.#fixtures;
  }
}
