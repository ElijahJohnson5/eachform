import { describe, expect, it } from 'vitest';

import { featureLabel, featureLabelFirst } from './feature-label.ts';

describe('featureLabel', () => {
  it('names a provider feature as Studio Home does, never by its id', () => {
    expect(featureLabel({ feature: 'equipment-management' })).toBe('Equipment management');
    expect(featureLabel({ feature: 'equipment-management', owner: 'provider', name: null })).toBe(
      'Equipment management',
    );
  });

  it('uses the name the organization gave its own feature', () => {
    expect(featureLabel({ feature: `studio-tenant-${'0'.repeat(32)}`, name: ' Crew board ' })).toBe(
      'Crew board',
    );
  });

  it('falls back to "your own feature" for an own feature without a name', () => {
    expect(featureLabel({ feature: `studio-tenant-${'0'.repeat(32)}`, name: '' })).toBe(
      'your own feature',
    );
    expect(featureLabel({ feature: 'crew-board', owner: 'tenant' })).toBe('your own feature');
    expect(featureLabelFirst({ feature: 'crew-board', owner: 'tenant' })).toBe('Your own feature');
  });
});
