/**
 * The feature storage of an operation case (`store`): an in-memory adapter seeded with the case's
 * entries, and what it holds after the call, in the suite's language-neutral form
 * (`StoreState`: keys in the TS Postgres adapter's layout, values as JSON or text).
 */

import { memoryStore } from '@eachform/server/storage/memory';
import type { MemoryStore } from '@eachform/server/storage/memory';

import type { StoreEntry, StoreState } from './fixtures.ts';

const decoder = new TextDecoder('utf-8', { fatal: true });

function bytesOf(entry: StoreEntry): Uint8Array {
  return Buffer.from('json' in entry ? JSON.stringify(entry.json) : entry.text, 'utf8');
}

/** An in-memory adapter holding `entries`, each at its version (written that many times). */
export async function seededStore(entries: StoreState): Promise<MemoryStore> {
  const store = memoryStore();
  for (const [key, entry] of Object.entries(entries)) {
    const value = bytesOf(entry);
    for (let version = 1; version <= entry.version; version += 1) {
      // oxlint-disable-next-line no-await-in-loop -- each write needs the previous version
      const result = await store.commit([
        { key, value, expectedVersion: version === 1 ? null : version - 1 },
      ]);
      if (!result.ok) throw new Error(`cannot seed ${key}`);
    }
  }
  return store;
}

/** One stored value as a case writes it: JSON for an object's UTF-8 JSON text, else text. */
function entryOf(value: Uint8Array, version: number): StoreEntry {
  const text = decoder.decode(value);
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a parsed JSON object
      return { version, json: parsed as Readonly<Record<string, unknown>> };
    }
  } catch {
    // Not JSON: an index entry's record id.
  }
  return { version, text };
}

/** Every entry `store` holds, in key order. */
export async function storeState(store: MemoryStore): Promise<StoreState> {
  const state: Record<string, StoreEntry> = {};
  for (const key of store.keys()) {
    // oxlint-disable-next-line no-await-in-loop -- a handful of keys, read in order
    const entry = await store.get(key);
    if (entry) state[key] = entryOf(entry.value, entry.version);
  }
  return state;
}
