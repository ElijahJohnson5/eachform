import { validateValue } from '@eachform/protocol';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { EachformConfigError } from './errors.ts';
import type { EachformServerOptions } from './server-options.ts';
import { createEachformServer } from './server.ts';
import { captureLogger } from './testing.ts';

const ROLES = {
  technician: { description: 'Works the jobs assigned to them.' },
  supervisor: { description: 'Oversees every job of the organization.' },
  admin: { description: 'Administers the organization.' },
};

function server(options: Partial<EachformServerOptions> = {}, actionRoles = ['technician']) {
  const built = createEachformServer({
    appId: 'fieldservice',
    environment: 'development',
    permissions: {
      'jobs.read': { description: 'Read jobs' },
      'notes.write': { description: 'Note' },
    },
    logger: captureLogger().logger,
    ...options,
  });
  built.resource('jobs.list', {
    version: '1.0.0',
    description: 'Jobs.',
    input: z.strictObject({}),
    output: z.strictObject({ items: z.array(z.strictObject({ id: z.string() })) }),
    permissions: ['jobs.read'],
    authorize: () => true,
    resolve: () => ({ items: [] }),
    catalog: { authorable: true },
  });
  built.action('jobs.note', {
    version: '1.0.0',
    description: 'Adds a note.',
    input: z.strictObject({ text: z.string().max(10) }),
    output: z.strictObject({ id: z.string().max(10) }),
    permissions: ['notes.write'],
    authorize: () => true,
    run: () => ({ id: 'n' }),
    catalog: { authorable: true, effect: { description: 'Writes a note.' }, roles: actionRoles },
  });
  built.pageSurface('custom.page', {
    version: '1.0.0',
    description: 'A page.',
    context: z.strictObject({ jobId: z.string().max(10).optional() }),
    permissions: ['jobs.read'],
    resources: ['jobs.list'],
    navigation: { placement: 'main', description: 'Main menu.' },
    authorize: () => true,
    catalog: { authorable: true, roles: ['supervisor', 'admin'] },
  });
  return built;
}

describe('declared roles in the catalog', () => {
  it('publishes the vocabulary and per-capability roles, navigation inheriting its surface', () => {
    const { catalog } = server({ roles: ROLES }, [
      'technician',
      'supervisor',
      'admin',
    ]).exportCatalog();
    validateValue('capability-catalog', catalog);
    expect(Object.keys(catalog.roles ?? {})).toEqual(['admin', 'supervisor', 'technician']);
    expect(catalog.capabilities['pageSurface:custom.page']?.roles).toEqual(['supervisor', 'admin']);
    expect(catalog.capabilities['navigation:custom.page']?.roles).toEqual(['supervisor', 'admin']);
    expect(catalog.capabilities['action:jobs.note']?.roles).toEqual([
      'technician',
      'supervisor',
      'admin',
    ]);
    expect(catalog.capabilities['resource:jobs.list']?.roles).toBeUndefined();
  });

  it('leaves out undeclared roles with a diagnostic and a fix', () => {
    const { catalog } = server({ roles: ROLES }, ['shop_lead']).exportCatalog();
    expect(catalog.capabilities['action:jobs.note']?.roles).toBeUndefined();
    expect(catalog.diagnostics).toContainEqual(
      expect.objectContaining({ code: 'catalog.role_undeclared', capability: 'action:jobs.note' }),
    );
  });

  it('has no vocabulary (and no check) when the server declares none', () => {
    const { catalog } = server({}, ['shop_lead']).exportCatalog();
    expect(catalog.roles).toBeUndefined();
    expect(catalog.capabilities['action:jobs.note']?.roles).toEqual(['shop_lead']);
  });

  it('refuses malformed role options at startup and registration', () => {
    expect(() => server({ roles: { 'Shop Lead': { description: 'x' } } })).toThrow(
      EachformConfigError,
    );
    expect(() => server({ roles: { lead: { description: '' } } })).toThrow(EachformConfigError);
    expect(() => server({ roles: ROLES }, [])).toThrow(EachformConfigError);
    expect(() => server({ roles: ROLES }, ['admin', 'admin'])).toThrow(EachformConfigError);
  });
});
