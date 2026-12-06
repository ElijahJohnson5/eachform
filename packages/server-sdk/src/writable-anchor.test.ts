import { validateValue } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { EachformConfigError } from './errors.ts';
import type { AccessClassOptions } from './registry.ts';
import { createEachformServer } from './server.ts';
import { captureLogger } from './testing.ts';

const JOB_OPEN = {
  field: 'status',
  not: ['completed'],
  description: 'Nothing new can be added to a completed job.',
};

function server(accessClass: Partial<AccessClassOptions> = {}) {
  const built = createEachformServer({
    appId: 'fieldservice',
    environment: 'development',
    permissions: { 'jobs.read': { description: 'Read jobs' } },
    logger: captureLogger().logger,
  });
  built.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A page.',
    context: z.strictObject({ jobId: z.string().max(10).optional() }),
    permissions: ['jobs.read'],
    accessClasses: {
      'job-anchored': {
        description: 'Records about a job follow the job.',
        anchor: { entity: 'job', context: 'jobId' },
        operations: ['read', 'list', 'create', 'update'],
        authorize: () => true,
        ...accessClass,
      },
    },
    authorize: () => true,
    catalog: { authorable: true },
  });
  return built;
}

describe('writable anchors (ADR-0039)', () => {
  it('are catalog metadata of the access class', () => {
    const { catalog } = server({ writable: JOB_OPEN }).exportCatalog();
    validateValue('capability-catalog', catalog);
    const accessClass = catalog.storage?.surfaces['custom.page']?.accessClasses['job-anchored'];
    expect(accessClass?.writable).toEqual(JOB_OPEN);
  });

  it('leave the catalog as it was when not described', () => {
    const { catalog } = server().exportCatalog();
    const accessClass = catalog.storage?.surfaces['custom.page']?.accessClasses['job-anchored'];
    expect(accessClass).toBeDefined();
    expect(accessClass).not.toHaveProperty('writable');
  });

  it.each([
    ['a field that is not a field name', { ...JOB_OPEN, field: 'Status' }, /writable.field/],
    ['no values', { ...JOB_OPEN, not: [] }, /writable.not/],
    ['a repeated value', { ...JOB_OPEN, not: ['completed', 'completed'] }, /writable.not/],
    ['nine values', { ...JOB_OPEN, not: 'abcdefghi'.split('') }, /writable.not/],
    ['no description', { ...JOB_OPEN, description: '' }, /writable.description/],
    ['an unknown option', { ...JOB_OPEN, when: 'open' }, /writable has no option when/],
  ])('refuse %s', (_name, writable, message) => {
    expect(() => server({ writable })).toThrow(message);
  });

  it('refuse a class that allows no writes', () => {
    expect(() => server({ writable: JOB_OPEN, operations: ['read', 'list'] })).toThrow(
      EachformConfigError,
    );
  });
});
