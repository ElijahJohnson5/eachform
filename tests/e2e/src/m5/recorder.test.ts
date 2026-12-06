// The M5′ recorder derives the §14 metrics only from recorded rows: times, turns, policy outcomes,
// provider actions and frozen-host changes, and renders them in the report.
import { describe, expect, it } from 'vitest';

import type { PartDigests } from './freeze.ts';
import { deriveMetrics, liveAt } from './recorder.ts';
import { renderReport } from './report.ts';
import type { RunData } from './run-data.ts';

const at = (seconds: number) => new Date(Date.UTC(2026, 11, 6, 9, 0, seconds));
/** A provider person's audit event. */
const audit = (
  action: string,
  actorType: string,
  subjectType: string,
  subjectId: string,
  trace: string,
  second: number,
) => ({
  action,
  actorType,
  actor: actorType === 'user' ? '1' : '1:x',
  subjectType,
  subjectId,
  trace,
  createdAt: at(second),
});
const PARTS: PartDigests = { host: 'h', engine: 'e', sdks: 's', platform: 'p' };

function run(overrides: Partial<RunData> = {}): RunData {
  return {
    tenant: 'tenant-a',
    freeze: { recordedAt: at(0), parts: PARTS, policyDigest: 'sha256:p', model: 'scripted' },
    features: [
      { id: 'f1', slug: 'studio-tenant-1', name: 'Equipment', ownerTenant: 'tenant-a' },
      { id: 'f2', slug: 'studio-tenant-2', name: 'Inspections', ownerTenant: 'tenant-a' },
      { id: 'f3', slug: 'studio-tenant-3', name: 'Theirs', ownerTenant: 'tenant-b' },
      { id: 'fx', slug: 'job-workbench', name: 'job-workbench', ownerTenant: undefined },
    ],
    conversations: [
      { id: 'c1', featureId: 'f1', createdAt: at(10) },
      { id: 'c2', featureId: 'f2', createdAt: at(100) },
      { id: 'c3', featureId: 'f1', createdAt: at(300) },
    ],
    turns: [
      {
        conversationId: 'c1',
        author: 'admin',
        kind: 'message',
        text: 'Make the tag required',
        createdAt: at(30),
      },
      { conversationId: 'c1', author: 'studio', kind: 'draft', text: '', createdAt: at(30) },
      {
        conversationId: 'c3',
        author: 'admin',
        kind: 'message',
        text: 'Make the tag required',
        createdAt: at(310),
      },
      {
        conversationId: 'c3',
        author: 'studio',
        kind: 'clarification',
        text: '',
        createdAt: at(310),
      },
      {
        conversationId: 'c3',
        author: 'admin',
        kind: 'message',
        text: 'Make the tag required',
        createdAt: at(320),
      },
      {
        conversationId: 'c3',
        author: 'studio',
        kind: 'unsupported',
        text: 'Saved records have no tag.',
        createdAt: at(320),
      },
      {
        conversationId: 'c2',
        author: 'admin',
        kind: 'message',
        text: 'Make the tag required',
        createdAt: at(140),
      },
      { conversationId: 'c2', author: 'studio', kind: 'draft', text: '', createdAt: at(140) },
    ],
    authoringTurns: [
      {
        conversationId: 'c1',
        kind: 'model',
        status: 'saved',
        failure: null,
        createdAt: at(11),
        updatedAt: at(30),
      },
      {
        conversationId: 'c1',
        kind: 'edit',
        status: 'saved',
        failure: null,
        createdAt: at(40),
        updatedAt: at(40),
      },
      {
        conversationId: 'c3',
        kind: 'model',
        status: 'failed',
        failure: 'stopped',
        createdAt: at(330),
        updatedAt: at(331),
      },
    ],
    drafts: [
      { conversationId: 'c1', version: 1, createdAt: at(30) },
      { conversationId: 'c1', version: 2, createdAt: at(40) },
      { conversationId: 'c2', version: 1, createdAt: at(140) },
    ],
    requests: [
      {
        id: 'r1',
        featureId: 'f1',
        tenant: 'tenant-a',
        kind: 'publish',
        version: '1.0.0',
        state: 'active',
        createdAt: at(50),
        decidedAt: at(50),
      },
      {
        id: 'r2',
        featureId: 'f2',
        tenant: 'tenant-a',
        kind: 'publish',
        version: '1.0.0',
        state: 'active',
        createdAt: at(150),
        decidedAt: at(400),
      },
      {
        id: 'r3',
        featureId: 'f1',
        tenant: 'tenant-a',
        kind: 'rollback',
        version: '1.0.0',
        state: 'active',
        createdAt: at(500),
        decidedAt: at(500),
      },
    ],
    decisions: [
      {
        id: 'd1',
        featureId: 'f1',
        requestId: 'r1',
        kind: 'publish',
        outcome: 'permit',
        rules: ['new-features-and-pages'],
        actorKind: 'policy',
        decidedBy: null,
        createdAt: at(50),
      },
      {
        id: 'd2',
        featureId: 'f2',
        requestId: 'r2',
        kind: 'publish',
        outcome: 'review',
        rules: [],
        actorKind: 'policy',
        decidedBy: null,
        createdAt: at(150),
      },
      {
        id: 'd3',
        featureId: 'f2',
        requestId: 'r2',
        kind: 'publish',
        outcome: 'permit',
        rules: [],
        actorKind: 'user',
        decidedBy: 'owner@acme.test',
        createdAt: at(400),
      },
      {
        id: 'd4',
        featureId: 'f1',
        requestId: null,
        kind: 'publish',
        outcome: 'deny',
        rules: [],
        actorKind: 'policy',
        decidedBy: null,
        createdAt: at(450),
      },
      {
        id: 'd5',
        featureId: 'f1',
        requestId: 'r3',
        kind: 'rollback',
        outcome: 'permit',
        rules: [],
        actorKind: 'policy',
        decidedBy: null,
        createdAt: at(500),
      },
    ],
    installations: [
      { id: 'i1', featureId: 'f1', tenant: 'tenant-a' },
      { id: 'i2', featureId: 'f2', tenant: 'tenant-a' },
      { id: 'ix', featureId: 'fx', tenant: 'tenant-a' },
    ],
    snapshots: [
      { generation: 1, createdAt: at(5), installations: [] },
      {
        generation: 2,
        createdAt: at(55),
        installations: [{ tenant: 'tenant-a', feature: 'studio-tenant-1' }],
      },
      {
        generation: 3,
        createdAt: at(405),
        installations: [
          { tenant: 'tenant-a', feature: 'studio-tenant-1' },
          { tenant: 'tenant-a', feature: 'studio-tenant-2' },
        ],
      },
    ],
    acks: [
      { createdAt: at(6), state: 'active', generation: 1 },
      { createdAt: at(57), state: 'active', generation: 2 },
      { createdAt: at(409), state: 'active', generation: 3 },
    ],
    humanAudit: [
      // The Console approval: one request approves the revision, installs it and decides.
      audit('artifact.approved', 'user', 'artifact', 'a2', 't2', 400),
      audit('installation.created', 'user', 'installation', 'i2', 't2', 400),
      audit('publication.approved', 'user', 'publication_request', 'r2', 't2', 400),
      audit('installation.created', 'user_token', 'installation', 'ix', 't3', 600),
    ],
    policyRevisions: [
      { revision: 2, digest: 'sha256:p', preset: 'recommended', createdAt: at(-5) },
    ],
    contractChanges: [],
    frozenChecks: [{ at: at(60), changed: [] }],
    changedAtReport: [],
    ...overrides,
  };
}

describe('M5′ recorder', () => {
  it('times each feature from its first prompt to its first draft and to the runtime running it', () => {
    const [equipment, inspections] = deriveMetrics(run()).features;
    expect(equipment).toMatchObject({
      feature: { name: 'Equipment' },
      previewSeconds: 20,
      liveSeconds: 47,
      conversations: 2,
      adminTurns: 3,
      directEdits: 1,
      clarifications: 1,
      turnsWithoutDraft: 1,
      failedTurns: 1,
    });
    expect(equipment?.refusals.map((r) => [r.asked, r.said])).toEqual([
      ['Make the tag required', 'Saved records have no tag.'],
    ]);
    // Reviewed: live includes the wait for the provider.
    expect(inspections).toMatchObject({ previewSeconds: 40, liveSeconds: 309 });
  });

  it('only counts features of the run tenant, in order of their first prompt', () => {
    expect(deriveMetrics(run()).features.map((m) => m.feature.name)).toEqual([
      'Equipment',
      'Inspections',
    ]);
  });

  it('separates review approvals from provider actions on in-policy changes', () => {
    const metrics = deriveMetrics(run());
    const [equipment, inspections] = metrics.features;
    // Approving also approved the revision and installed it, in the same request: one review.
    expect(inspections?.reviewActions.map((e) => e.action)).toEqual([
      'artifact.approved',
      'installation.created',
      'publication.approved',
    ]);
    expect(inspections?.inPolicyProviderActions).toEqual([]);
    expect(equipment?.inPolicyProviderActions).toEqual([]);
    // The reshape fixture's install belongs to no tenant feature: provider setup.
    expect(metrics.providerSetupActions.map((e) => e.subjectId)).toEqual(['ix']);

    const touched = deriveMetrics(
      run({
        humanAudit: [audit('installation.disabled', 'user_token', 'installation', 'i1', 't4', 700)],
      }),
    );
    expect(touched.features[0]?.inPolicyProviderActions.map((e) => e.action)).toEqual([
      'installation.disabled',
    ]);
  });

  it('lists policy outcomes, with the deciding person for reviewed ones', () => {
    const [equipment, inspections] = deriveMetrics(run()).features;
    expect(equipment?.publications.map((p) => [p.kind, p.outcome, p.decidedBy])).toEqual([
      ['publish', 'permit', 'policy'],
      ['publish', 'deny', 'policy'],
      ['rollback', 'permit', 'policy'],
    ]);
    expect(inspections?.publications[0]?.decidedBy).toBe('approved by owner@acme.test');
  });

  it('flags frozen parts that changed before a feature went live, and policy changes after the freeze', () => {
    const metrics = deriveMetrics(
      run({
        frozenChecks: [{ at: at(50), changed: ['host'] }],
        policyRevisions: [{ revision: 3, digest: 'sha256:q', preset: 'open', createdAt: at(200) }],
      }),
    );
    expect(metrics.features[0]?.hostChanges).toEqual(['host']);
    expect(metrics.policyChanges.map((r) => r.revision)).toEqual([3]);
  });

  it('is not live without an active acknowledgement of an installing snapshot', () => {
    const data = run({ acks: [{ createdAt: at(57), state: 'failed', generation: 2 }] });
    expect(liveAt(data, 'studio-tenant-1', 'tenant-a')).toBeUndefined();
    expect(deriveMetrics(data).features[0]?.liveSeconds).toBeUndefined();
  });

  it('renders the §14 table, the cases and the held-out request', () => {
    const report = renderReport({
      title: 'Test run',
      generatedAt: at(900),
      metrics: deriveMetrics(run()),
      freezeFile: 'docs/m5/freeze.md',
      model: 'scripted',
      consoleApp: 'http://127.0.0.1:8005/orgs/acme/apps/fieldservice',
      environment: 'development',
      seal: {
        seal: 1,
        algorithm: 'sha256(salt-hex + "\\n" + text)',
        salt: 'aa',
        digest: 'sha256:d',
        bytes: 99,
        sealedAt: '2026-12-01T00:00:00.000Z',
      },
      opened: { opened: 1, digest: 'sha256:d', openedAt: at(50).toISOString(), verified: true },
      heldOut: { expressible: 'fail', limiting: 'team membership' },
    });
    expect(report).toContain('| Provider human actions for in-policy changes | 0 | 0 (pass) |');
    expect(report).toContain(
      '| Equipment | 20 s (pass) | 47 s (pass) | 3 + 1 edits, 1 questions | 0 | 0 | 0 |',
    );
    expect(report).toContain(
      '**Routed to review**: Inspections publish 1.0.0: review (approved by owner@acme.test)',
    );
    expect(report).toContain('/environments/development/reviews/r2');
    expect(report).toContain('**Denied**: Equipment');
    expect(report).toContain('**Rollback**: Equipment');
    expect(report).toContain(
      '**Refused by Studio**: Equipment at 2026-12-06T09:05:20Z: asked “Make the tag required”; Studio: “Saved records have no tag.”',
    );
    expect(report).toContain('Expressible: **fail**; limiting primitive: team membership.');
    expect(report).toContain('Made after opening: Inspections.');
  });
});
