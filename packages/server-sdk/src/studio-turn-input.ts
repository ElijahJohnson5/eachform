/**
 * The exact body of a direct edit (E3-b): `{ turnId, expectedVersion, ops }` with the operations
 * from the preview (the engine parses and checks them: here they are only bounded), or
 * `{ turnId, expectedVersion, undo: { turnId } }`. Anything else is `undefined`.
 */
import { isJsonObject, type JsonObject } from './json-data.ts';
import { declaresMoreThan, readLimited } from './streams.ts';
import { UUID } from './studio-authoring.ts';

/** An edit batch is at most 40 operations (ADR-0029), each small. */
const MAX_EDIT_BYTES = 32 * 1024;

export type EditBody =
  | { readonly turnId: string; readonly expectedVersion: number; readonly ops: unknown }
  | {
      readonly turnId: string;
      readonly expectedVersion: number;
      readonly undo: { readonly turnId: string };
    };

const id = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

export async function readEditBody(request: Request): Promise<EditBody | undefined> {
  if (declaresMoreThan(request.headers.get('content-length'), MAX_EDIT_BYTES)) return undefined;
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(type)) return undefined;
  try {
    const bytes = await readLimited(request.body, MAX_EDIT_BYTES);
    if (!bytes) return undefined;
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!isJsonObject(value)) return undefined;
    const { turnId, expectedVersion, ops, undo } = value;
    const keys = Object.keys(value).toSorted().join(',');
    if (
      !id(turnId) ||
      typeof expectedVersion !== 'number' ||
      !Number.isSafeInteger(expectedVersion) ||
      expectedVersion < 0
    ) {
      return undefined;
    }
    if (keys === 'expectedVersion,ops,turnId' && isJsonObject(ops)) {
      return { turnId, expectedVersion, ops };
    }
    if (
      keys === 'expectedVersion,turnId,undo' &&
      isJsonObject(undo) &&
      Object.keys(undo).join(',') === 'turnId' &&
      id(undo['turnId']) &&
      undo['turnId'] !== turnId
    ) {
      return { turnId, expectedVersion, undo: { turnId: undo['turnId'] } };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** A turn as the control plane reports it (`GET …/turns/{turnId}`). */
export interface TurnStatus {
  readonly kind: 'model' | 'edit';
  readonly status: 'running' | 'saved' | 'failed';
  readonly failure: string | null;
  readonly version: number | null;
  readonly changes: readonly string[];
  readonly inverse: readonly JsonObject[] | null;
}

const MAX_LINES = 200;
const MAX_LINE = 600;

function readLines(value: unknown): string[] | undefined {
  return Array.isArray(value) &&
    value.length <= MAX_LINES &&
    value.every((line) => typeof line === 'string' && line.length <= MAX_LINE)
    ? value.filter((line): line is string => typeof line === 'string')
    : undefined;
}

function readBatches(value: unknown): JsonObject[] | null | undefined {
  if (value === null || value === undefined) return null;
  return Array.isArray(value) && value.every((batch) => isJsonObject(batch))
    ? value.filter((batch): batch is JsonObject => isJsonObject(batch))
    : undefined;
}

/** The control plane's view of turn `turnId`, checked; `undefined` for anything else. */
export function readTurnStatus(value: JsonObject, turnId: string): TurnStatus | undefined {
  const { kind, status, failure, version } = value;
  const changes = readLines(value['changes']);
  const inverse = readBatches(value['inverse']);
  if (
    value['turnId'] !== turnId ||
    (kind !== 'model' && kind !== 'edit') ||
    (status !== 'running' && status !== 'saved' && status !== 'failed') ||
    !(failure === null || (typeof failure === 'string' && failure.length <= 64)) ||
    !(version === null || (typeof version === 'number' && Number.isSafeInteger(version))) ||
    !changes ||
    inverse === undefined
  ) {
    return undefined;
  }
  return { kind, status, failure, version, changes, inverse };
}
