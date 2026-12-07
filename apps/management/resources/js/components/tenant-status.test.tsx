import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { TenantStatusList } from './tenant-status.tsx';
import type { TenantStatus } from './tenant-status.tsx';

afterEach(cleanup);

const DIGEST = `sha256:${'ab'.repeat(32)}`;

function status(unreachable: TenantStatus['unreachable']): TenantStatus {
  return {
    environment: 'development',
    tenant: { externalId: 'tenant-a', name: 'Northwind Plumbing' },
    state: 'live',
    turnedOffBy: null,
    revision: { version: '1.1.0', artifactDigest: DIGEST },
    reason: null,
    waiting: null,
    carriedBy: 3,
    observedGeneration: 3,
    observedArtifact: DIGEST,
    changedAt: null,
    history: [
      {
        version: '1.1.0',
        artifactDigest: DIGEST,
        cause: 'installation.created',
        enabled: true,
        request: null,
        at: '2026-12-01T10:00:00Z',
      },
    ],
    unreachable,
  };
}

describe('TenantStatusList', () => {
  it('says in one line which UI never shows and what to do, details folded away', () => {
    render(
      <TenantStatusList
        org="acme"
        app="fieldservice"
        tenants={[
          status([
            {
              code: 'unreachable_ui',
              feature: 'notes',
              kind: 'slot',
              id: 'job.details.sidebar',
              label: 'Job sidebar',
              navigation: false,
              missing: [{ permission: 'jobs.read', cause: 'not_granted' }],
              message: 'unused here',
              remedy: 'Grant jobs.read.',
            },
            {
              code: 'unreachable_ui',
              feature: 'notes',
              kind: 'page',
              id: 'list',
              label: 'Notes',
              surface: 'custom.page',
              navigation: true,
              missing: [{ permission: 'notes.read', cause: 'not_requested' }],
              message: 'unused here',
              remedy: 'Request notes.read in the feature, then grant it.',
            },
          ]),
        ]}
      />,
    );
    expect(
      screen.getByText('Its panel in “Job sidebar” never shows: grant jobs.read.'),
    ).toBeTruthy();
    expect(
      screen.getByText(
        'Its page “Notes” never opens, nor its menu link: request notes.read in the feature, then grant it.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('Withheld slot').closest('details')).toBeTruthy();
    expect(screen.getByText('(not requested by the feature)', { exact: false })).toBeTruthy();
  });

  it('names the records a page needs and the installation does not grant', () => {
    render(
      <TenantStatusList
        org="acme"
        app="fieldservice"
        tenants={[
          status([
            {
              code: 'unreachable_ui',
              feature: 'notes',
              kind: 'page',
              id: 'list',
              label: 'Notes',
              navigation: false,
              missing: [],
              records: [
                {
                  collection: 'notes',
                  collectionGranted: true,
                  operations: ['list', 'create'],
                  granted: ['read'],
                },
              ],
              message: 'unused here',
              remedy: 'Grant read, list and create on the notes collection.',
            },
          ]),
        ]}
      />,
    );
    expect(
      screen.getByText(
        'Its page “Notes” never opens: grant read, list and create on the notes collection.',
      ),
    ).toBeTruthy();
    expect(screen.getByText('list, create')).toBeTruthy();
  });

  it('shows no warning when everything can show', () => {
    render(<TenantStatusList org="acme" app="fieldservice" tenants={[status([])]} />);
    expect(screen.queryByText(/never shows|never opens/)).toBeNull();
  });
});
