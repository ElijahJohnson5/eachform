import { router } from '@inertiajs/react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import type { OrgContext } from '@/types/index.ts';
import type { ReviewDetail } from '@/types/review.ts';

import { ChangeList } from './change-list.tsx';
import { DecisionPanel } from './decision-panel.tsx';

afterEach(cleanup);

const ARTIFACT = `sha256:${'ab'.repeat(32)}`;
const BINDING = `sha256:${'cd'.repeat(32)}`;
const EVIDENCE = `sha256:${'ef'.repeat(32)}`;
const ID = '01a24503-75a1-7ff2-8702-bfd788ad3094';

function org(can: Partial<OrgContext['can']>): OrgContext {
  return {
    slug: 'acme',
    name: 'Acme',
    role: 'publisher',
    can: {
      registerContracts: false,
      activateContracts: false,
      pushDrafts: false,
      startBuilds: false,
      approve: true,
      install: true,
      manageCredentials: false,
      manageEnvironments: false,
      manageMembers: false,
      ...can,
    },
  };
}

function detail(overrides: Partial<ReviewDetail> = {}): ReviewDetail {
  return {
    request: {
      id: ID,
      environment: 'development',
      tenant: { externalId: 'tenant-b', name: 'Brightline Electric' },
      feature: 'equipment-management',
      featureName: null,
      version: '2.0.0',
      kind: 'publish',
      state: 'awaiting_approval',
      studioState: 'awaiting_approval',
      origin: 'studio_draft',
      requestedAt: '2026-12-01T10:00:00Z',
      decidedAt: null,
      reason: null,
      summary: null,
      decidedBy: null,
      policyReasons: [],
    },
    status: { state: 'awaiting_approval', reason: null, nextStep: null, observedGeneration: null },
    review: {
      version: '2.0.0',
      description: null,
      pages: [],
      collections: [],
      permissions: [],
      resources: [],
      actions: [],
      hostDecides: true,
    },
    base: null,
    current: null,
    pages: [],
    slots: [],
    fixtures: null,
    hooks: [],
    freshness: { current: true, changed: [] },
    decision: { artifactDigest: ARTIFACT, bindingDigest: BINDING, evidence: [EVIDENCE] },
    decidedBy: null,
    binding: {},
    policy: null,
    regions: [],
    menus: [],
    restore: null,
    vocabulary: { permissions: {}, capabilities: {} },
    ...overrides,
  };
}

describe('DecisionPanel', () => {
  it('approves with the digests the page displayed, without showing them', async () => {
    const user = userEvent.setup();
    const posted: { url: string; data: unknown }[] = [];
    const stop = router.on('before', (event) => {
      posted.push({ url: event.detail.visit.url.pathname, data: event.detail.visit.data });
      return false;
    });
    render(<DecisionPanel org={org({})} app="fieldservice" detail={detail()} />);
    expect(screen.queryByText(/sha256/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Approve and publish' }));
    stop();
    expect(posted).toEqual([
      {
        url: `/orgs/acme/apps/fieldservice/environments/development/reviews/${ID}/approval`,
        data: { artifact_digest: ARTIFACT, binding_digest: BINDING, evidence: [EVIDENCE] },
      },
    ]);
  });

  it('disables both actions with the reason for a member who cannot approve', () => {
    render(
      <DecisionPanel
        org={org({ approve: false, install: false })}
        app="fieldservice"
        detail={detail()}
      />,
    );
    const approve = screen.getByRole('button', { name: 'Approve and publish' });
    expect(approve).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Refuse…' })).toHaveProperty('disabled', true);
    expect(approve.getAttribute('aria-describedby')).toBe('approve-blocked');
    expect(screen.getByText(/needs the publisher or owner role/).textContent).toMatch(/Approving/);
  });

  it('allows only refusing a request that changed since the tenant asked, and says what changed', () => {
    render(
      <DecisionPanel
        org={org({})}
        app="fieldservice"
        detail={detail({ freshness: { current: false, changed: ['base'] } })}
      />,
    );
    expect(screen.getByRole('button', { name: 'Approve and publish' })).toHaveProperty(
      'disabled',
      true,
    );
    expect(screen.getByRole('button', { name: 'Refuse…' })).toHaveProperty('disabled', false);
    expect(screen.getByText(/the tenant’s installed revision changed/)).toBeTruthy();
  });

  it('shows the outcome instead of actions once decided', () => {
    render(
      <DecisionPanel
        org={org({})}
        app="fieldservice"
        detail={detail({
          request: {
            ...detail().request,
            state: 'refused',
            reason: 'Not this quarter',
            decidedAt: '2026-12-02T10:00:00Z',
          },
          status: { state: 'refused', reason: null, nextStep: null, observedGeneration: null },
          decidedBy: 'Pat Publisher',
        })}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Approve and publish' })).toBeNull();
    expect(screen.getByText('Refused')).toBeTruthy();
    expect(screen.getByText('“Not this quarter”')).toBeTruthy();
    expect(screen.getByText(/Decided by Pat Publisher/)).toBeTruthy();
  });
});

describe('ChangeList', () => {
  it('lists each change as a sentence', () => {
    render(
      <ChangeList
        summary={{
          pageTitles: {},
          permissions: {},
          firstPublish: false,
          changes: [{ kind: 'page_added', subject: 'equipment', before: null, after: 'Equipment' }],
        }}
      />,
    );
    expect(screen.getByRole('listitem').textContent).toBe('Adds the page “Equipment”');
  });
});
