import { describe, expect, it } from 'vitest';

import {
  decisionAlternatives,
  decisionReasons,
  draftStatus,
  featureStatus,
  isPending,
  publicationStatus,
} from './status.ts';
import type { StatusWords } from './status.ts';
import type { DraftBuild, FeatureState, Publication } from './types.ts';

const publisher: StatusWords = { provider: 'FieldOps', canPublish: true };
const author: StatusWords = { provider: 'FieldOps', canPublish: false };
const DIGEST = `sha256:${'c'.repeat(64)}`;

const request = (state: string, more: Partial<Publication> = {}): Publication => ({
  id: '01980000-0000-7000-8000-0000000000a1',
  kind: 'publish',
  state,
  version: '1.1.0',
  artifactDigest: DIGEST,
  reason: null,
  nextStep: null,
  ...more,
});

const build = (more: Partial<DraftBuild> = {}): DraftBuild => ({
  id: '01980000-0000-7000-8000-0000000000b1',
  draftVersion: 2,
  state: 'ready',
  artifactDigest: DIGEST,
  offer: '01980000-0000-7000-8000-0000000000c1',
  code: null,
  reason: null,
  publication: null,
  ...more,
});

const feature = (more: Partial<FeatureState> = {}): FeatureState => ({
  feature: 'equipment-management',
  active: { version: '1.0.0', artifactDigest: DIGEST, state: 'enabled' },
  offers: [],
  requests: [],
  history: [],
  ...more,
});

describe('a draft’s status', () => {
  it('has none before the first draft', () => {
    expect(draftStatus({ draftVersion: null, builds: [] }, publisher)).toBeNull();
  });

  it('is a private draft until it is checked, then ready to publish', () => {
    const draft = draftStatus({ draftVersion: 2, builds: [] }, publisher);
    expect(draft).toMatchObject({
      kind: 'draft',
      label: 'Draft',
      sentence: 'Draft: your team doesn’t see it until you publish.',
      action: 'publish',
    });
    expect(
      draftStatus(
        { draftVersion: 2, builds: [build({ state: 'building', offer: null })] },
        publisher,
      ),
    ).toMatchObject({ kind: 'checking', label: 'Checking', tone: 'progress' });
    expect(draftStatus({ draftVersion: 2, builds: [build()] }, publisher)).toMatchObject({
      kind: 'ready',
      label: 'Ready to publish',
      action: 'publish',
    });
  });

  it('asks an admin to publish when the host withholds publishing', () => {
    expect(draftStatus({ draftVersion: 2, builds: [build()] }, author)).toMatchObject({
      kind: 'ready',
      label: 'Ask an admin to publish',
      action: null,
    });
    expect(draftStatus({ draftVersion: 2, builds: [] }, author)).toMatchObject({
      kind: 'draft',
      action: null,
    });
  });

  it('ignores a build of an earlier draft', () => {
    expect(draftStatus({ draftVersion: 3, builds: [build()] }, publisher)).toMatchObject({
      kind: 'draft',
    });
  });

  it('says why a check failed, with one way forward', () => {
    expect(
      draftStatus(
        { draftVersion: 2, builds: [build({ state: 'failed', reason: 'Asset tag is required.' })] },
        publisher,
      ),
    ).toMatchObject({ kind: 'blocked', detail: 'Asset tag is required.', action: 'check-again' });
  });

  it('follows the draft’s publication once it is requested', () => {
    expect(
      draftStatus(
        { draftVersion: 2, builds: [build({ publication: request('active') })] },
        publisher,
      ),
    ).toMatchObject({ kind: 'live', label: 'Live', sentence: 'Live for your team.' });
    // A replaced request leaves the draft ready to publish again.
    expect(
      draftStatus(
        { draftVersion: 2, builds: [build({ publication: request('replaced') })] },
        publisher,
      ),
    ).toMatchObject({ kind: 'ready' });
  });
});

describe('a publication’s status', () => {
  it('uses the Console’s words for each state', () => {
    const labels = [
      'awaiting_approval',
      'deploying',
      'active',
      'blocked',
      'refused',
      'stale',
      'failed',
    ].map((state) => publicationStatus(request(state), publisher).label);
    expect(labels).toEqual([
      'Waiting for review',
      'Publishing',
      'Live',
      'Blocked',
      'Refused',
      'Ready to publish',
      'Failed',
    ]);
  });

  it('names the provider and the reason a request waits for review', () => {
    expect(
      publicationStatus(
        request('awaiting_approval', {
          nextStep: 'Your provider runs its own tests on this revision before approving it.',
        }),
        publisher,
      ),
    ).toMatchObject({
      kind: 'review',
      sentence: 'Waiting for FieldOps review. Your live version keeps running meanwhile.',
      detail: 'Your provider runs its own tests on this revision before approving it.',
    });
  });

  it('shows a policy review with the reasons the policy gave', () => {
    expect(
      publicationStatus(
        request('review', {
          decision: { outcome: 'review', reasons: [{ message: 'Uses Record inspection.' }] },
        }),
        publisher,
      ),
    ).toMatchObject({ kind: 'review', detail: 'Uses Record inspection.' });
  });

  it('shows a policy denial with its reason and a supported alternative', () => {
    expect(
      publicationStatus(
        request('refused', {
          decision: {
            outcome: 'deny',
            reasons: [
              {
                message: 'Makes “Serial” required, which existing records don’t have.',
                alternative: 'Remove the required field, or make it optional.',
              },
            ],
            alternatives: ['Remove the required field, or make it optional.'],
          },
        }),
        publisher,
      ),
    ).toMatchObject({
      kind: 'denied',
      label: 'Denied',
      detail: 'Makes “Serial” required, which existing records don’t have.',
      alternative: 'Remove the required field, or make it optional.',
      action: 'edit',
    });
    // Without the policy (today's control plane), a provider refusal says so plainly.
    expect(
      publicationStatus(request('refused', { reason: 'Not this quarter.' }), publisher),
    ).toMatchObject({ kind: 'denied', label: 'Refused', detail: 'Not this quarter.' });
  });

  it('gives blocked and failed states one sentence and one action', () => {
    const blocked = publicationStatus(request('blocked'), publisher);
    expect(blocked.sentence).toBe(
      'FieldOps hasn’t finished switching this change on. Your live version is unchanged.',
    );
    expect(blocked.action).toBe('refresh');
    expect(publicationStatus(request('failed'), publisher).action).toBe('publish-again');
    expect(publicationStatus(request('failed'), author).action).toBeNull();
  });

  it('never puts digests in the words', () => {
    for (const state of ['awaiting_approval', 'deploying', 'active', 'blocked', 'stale']) {
      const words = publicationStatus(request(state, { reason: null }), publisher);
      expect(JSON.stringify(words)).not.toContain('sha256');
    }
  });
});

describe('a feature’s status on Home', () => {
  it('is live, turned off, or what its newest request is doing', () => {
    expect(featureStatus(feature(), publisher)).toMatchObject({ kind: 'live' });
    expect(
      featureStatus(
        feature({ active: { version: '1.0.0', artifactDigest: DIGEST, state: 'disabled' } }),
        publisher,
      ),
    ).toMatchObject({ kind: 'off', label: 'Turned off' });
    const waiting = feature({ requests: [request('awaiting_approval')] });
    expect(featureStatus(waiting, publisher)).toMatchObject({ kind: 'review' });
    expect(isPending(waiting)).toBe(true);
    // A finished or refused request doesn't change what the team has.
    const refused = feature({ requests: [request('refused')] });
    expect(featureStatus(refused, publisher)).toMatchObject({ kind: 'live' });
    expect(isPending(refused)).toBe(false);
  });
});

describe('policy decisions', () => {
  it('reads reasons and alternatives as the control plane sends them, and skips other shapes', () => {
    const decision = {
      outcome: 'deny',
      reasons: [
        { message: 'Drops a field.', alternative: 'Hide it instead.' },
        { message: 'Drops a field.' },
        { code: 'no.message' },
      ],
      alternatives: ['Hide it instead.', 'Ask FieldOps.'],
    };
    expect(decisionReasons(decision)).toBe('Drops a field.');
    expect(decisionAlternatives(decision)).toBe('Hide it instead. Ask FieldOps.');
    expect(decisionReasons({ outcome: 'review' })).toBeNull();
    expect(decisionAlternatives(null)).toBeNull();
  });
});

describe('features nothing of which is live yet (ADR-0033)', () => {
  const own: FeatureState = {
    feature: 'studio-tenant-01980000000070008000000000000abc',
    owner: 'tenant',
    active: null,
    offers: [],
    requests: [],
    history: [],
  };

  it('calls the organization’s own unpublished feature a draft', () => {
    expect(featureStatus(own, publisher)).toMatchObject({
      kind: 'draft',
      label: 'Draft',
      sentence: 'Not published yet: your team doesn’t see it.',
    });
  });

  it('does not promise a live version that keeps running', () => {
    const waiting = featureStatus({ ...own, requests: [request('awaiting_approval')] }, publisher);
    expect(waiting).toMatchObject({ kind: 'review', label: 'Waiting for review' });
    expect(waiting.sentence).toBe(
      'Waiting for FieldOps review. Your team gets it once FieldOps approves it.',
    );
    const draft = draftStatus(
      { draftVersion: 2, builds: [build({ publication: request('deploying') })], live: false },
      publisher,
    );
    expect(draft?.sentence).toBe('Publishing… your team gets it once it is switched on.');
    expect(publicationStatus(request('failed'), publisher, false).sentence).toBe(
      'Publishing didn’t finish. Nothing changed for your team.',
    );
  });
});
