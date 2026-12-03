import { describe, expect, it } from 'vitest';

import { NotJsonError, isJsonObject, toJsonData } from './json-data.ts';

function problem(value: unknown, maxDepth?: number): NotJsonError | undefined {
  try {
    toJsonData(value, maxDepth);
  } catch (error) {
    if (error instanceof NotJsonError) return error;
    throw error;
  }
  return undefined;
}

describe('toJsonData', () => {
  it('returns a detached deep copy of plain JSON', () => {
    const original = { a: [1, 'x', true, null, { b: 2 }] };
    const copy = toJsonData(original);
    expect(copy).toEqual(original);
    original.a.push('later');
    expect(copy).toEqual({ a: [1, 'x', true, null, { b: 2 }] });
  });

  it('rejects lone surrogates in values and member names (never replaces them)', () => {
    expect(problem({ name: 'ok \ud800' })?.path).toBe('/name');
    expect(problem({ list: ['\udc00'] })?.path).toBe('/list/0');
    expect(problem({ ['\ud83d']: 1 })?.message).toContain('lone surrogate');
    // A well-formed pair is fine.
    expect(toJsonData({ emoji: '😀' })).toEqual({ emoji: '😀' });
  });

  it.each<[string, string, unknown]>([
    ['a Date', '/at', { at: new Date(0) }],
    ['NaN', '/n', { n: Number.NaN }],
    ['Infinity', '/n', { n: Infinity }],
    ['a bigint', '/big', { big: 1n }],
    ['a function', '/fn', { fn: () => 1 }],
    ['a Map', '/map', { map: new Map() }],
    ['an undefined array item', '/list/0', { list: [undefined] }],
    ['a Buffer', '/buf', { buf: Buffer.from('secret-bytes') }],
    ['a symbol key', '', { [Symbol('s')]: 1 }],
    ['a Set under an escaped key', '/a~1b~0c', { 'a/b~c': new Set() }],
  ])('rejects %s at %j without echoing it', (_name, path, value) => {
    const error = problem(value);
    expect(error?.path).toBe(path);
    expect(error?.message).not.toContain('secret-bytes');
  });

  it('drops undefined members like JSON.stringify and normalizes -0', () => {
    expect(toJsonData({ a: undefined, b: -0 })).toEqual({ b: 0 });
    const copy = toJsonData({ b: -0 });
    expect(isJsonObject(copy) && Object.is(copy['b'], 0)).toBe(true);
  });

  it('keeps __proto__ as an ordinary member', () => {
    const value: unknown = JSON.parse('{"__proto__": {"polluted": true}}');
    const copy = toJsonData(value);
    expect(isJsonObject(copy) && Object.hasOwn(copy, '__proto__')).toBe(true);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it('rejects cycles and excessive depth as too_deep', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    expect(problem(cyclic)?.code).toBe('too_deep');
    expect(problem({ a: { b: { c: {} } } }, 3)?.code).toBe('too_deep');
    expect(problem({ a: { b: {} } }, 3)).toBeUndefined();
  });
});
