import { describe, expect, it } from 'vitest';

import { describeStorageAdapter } from './conformance.ts';
import { memoryStore } from './memory.ts';
/** U+FFFD, a BMP code point above the surrogates (spelled out: the formatter prints it raw). */
const REPLACEMENT = String.fromCodePoint(0xfffd);

describeStorageAdapter('memory', () => Promise.resolve({ adapter: memoryStore() }), {
  describe,
  it,
});

describe('memoryStore', () => {
  it('lists its keys in scan order', async () => {
    const store = memoryStore();
    await store.commit([
      { key: 'b', value: new Uint8Array([1]), expectedVersion: null },
      { key: '😀', value: new Uint8Array([2]), expectedVersion: null },
      { key: REPLACEMENT, value: new Uint8Array([3]), expectedVersion: null },
    ]);
    expect(store.keys()).toEqual(['b', REPLACEMENT, '😀']);
  });
});
