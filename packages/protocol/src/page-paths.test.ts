import { describe, expect, it } from 'vitest';

import { pagePath, parsePagePath, samePagePath } from './page-paths.ts';
import { messageFields } from './semantic-pages.ts';

const PARENTS = { 'equipment-checkout': 'equipment', 'checkout-return': 'equipment-checkout' };

describe('pagePath', () => {
  it('is the parents top first, then the page', () => {
    expect(pagePath('checkout-return', PARENTS)).toEqual([
      'equipment',
      'equipment-checkout',
      'checkout-return',
    ]);
    expect(pagePath('equipment-checkout', PARENTS)).toEqual(['equipment', 'equipment-checkout']);
  });

  it('is the slug alone for a top page or without parents', () => {
    expect(pagePath('equipment', PARENTS)).toEqual(['equipment']);
    expect(pagePath('equipment')).toEqual(['equipment']);
  });

  it('stops at three pages when the parents loop', () => {
    expect(pagePath('a', { a: 'b', b: 'a' })).toEqual(['a', 'b', 'a']);
  });

  it('ignores inherited members', () => {
    expect(pagePath('constructor', {})).toEqual(['constructor']);
  });
});

describe('parsePagePath', () => {
  it('accepts one to three slugs', () => {
    expect(parsePagePath('equipment')).toEqual(['equipment']);
    expect(parsePagePath('equipment/equipment-checkout')).toEqual([
      'equipment',
      'equipment-checkout',
    ]);
    expect(parsePagePath(['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
  });

  it.each([
    ['empty', ''],
    ['leading slash', '/equipment'],
    ['trailing slash', 'equipment/'],
    ['doubled slash', 'equipment//checkout'],
    ['dot', 'equipment/.'],
    ['dot dot', 'equipment/../admin'],
    ['encoded slash', 'equipment%2Fcheckout'],
    ['upper case', 'Equipment'],
    ['too deep', 'a/b/c/d'],
    ['repeated', 'a/a'],
    ['too long', 'a'.repeat(65)],
    ['space', 'equipment checkout'],
  ])('refuses %s', (_name, path) => {
    expect(parsePagePath(path)).toBeUndefined();
  });

  it.each([
    ['no segments', []],
    ['a decoded slash inside a segment', ['equipment/checkout']],
    ['an empty segment', ['equipment', '']],
    ['dot dot', ['..', 'equipment']],
    ['a non-string', ['equipment', 7]],
  ])('refuses segments with %s', (_name, segments) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- hostile input on purpose
    expect(parsePagePath(segments as string[])).toBeUndefined();
  });
});

describe('samePagePath', () => {
  it('compares segments in order', () => {
    expect(samePagePath(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(samePagePath(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(samePagePath(['a'], ['a', 'b'])).toBe(false);
  });
});

describe('messageFields', () => {
  it('names each {field} and leaves other braces as text', () => {
    expect(messageFields('Checked out {equipment} to {borrower}')).toEqual([
      'equipment',
      'borrower',
    ]);
    expect(messageFields('Saved {not a field} {Upper} {} {ok')).toEqual([]);
    expect(messageFields('{{name}}')).toEqual(['name']);
  });
});
