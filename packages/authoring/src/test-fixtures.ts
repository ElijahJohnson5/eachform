// Shared fixtures for the authoring tests (not exported from the package entry): the reference app's catalog, contract, plans, fixtures and
// demo script, and an in-memory control plane that stores turns like the real one (CAS on version).
import { readFileSync } from 'node:fs';

import { digestJson } from '@eachform/protocol';
import type {
  AuthoringConversation,
  AuthoringSave,
  AuthoringTurnRecord,
} from '@eachform/server/studio';

import { checkPlan } from './plan/check.ts';
import { lowerPlan } from './plan/lower.ts';

const eachform = new URL('../../../apps/reference-field-service/eachform/', import.meta.url);

/** A reference-app file as JSON. */
export const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(new URL(path, eachform), 'utf8'));

export const catalog: unknown = readJson('contracts/fieldservice.catalog.json');
export const contract: unknown = readJson('contracts/fieldservice.contract.json');
export const plans: readonly unknown[] = [
  readJson('plans/equipment-management.plan.json'),
  readJson('plans/customer-issue-tracking.plan.json'),
  readJson('plans/scheduled-jobs.plan.json'),
  readJson('plans/guards/installation-compliance.plan.json'),
];
export const fixtures: readonly unknown[] = [
  readJson('previews/equipment-management.preview.json'),
  readJson('previews/customer-issue-tracking.preview.json'),
];
export const demoScript: unknown = readJson('authoring/studio-demo.script.json');

/** The manifest digest the installed revision of a reference plan has. */
export function manifestDigestOf(plan: unknown): string {
  const check = checkPlan({ plan, catalog, contract });
  if (!check.plan) throw new Error('reference plan does not check');
  // @ts-expect-error -- the catalog is validated by checkPlan
  return lowerPlan(check.plan, catalog).manifestDigest;
}

const ARTIFACT = `sha256:${'a'.repeat(64)}`;

/** The installation now: `artifactDigest`, a provider 1.0.0 the provider installed by default. */
export function installedAs(
  artifactDigest: string,
  more: Partial<NonNullable<AuthoringConversation['installed']>> = {},
): NonNullable<AuthoringConversation['installed']> {
  return {
    artifactDigest,
    version: '1.0.0',
    origin: { kind: 'provider' },
    cause: 'provider_installed',
    ...more,
  };
}

/** A fresh conversation on the installed revision of `feature`. */
export function conversationFor(feature: string, index: number): AuthoringConversation {
  const plan = plans[index];
  return {
    id: '00000000-0000-4000-8000-000000000001',
    tenant: 'tenant-a',
    feature,
    version: 0,
    state: 'open',
    base: {
      version: String(Reflect.get(Reflect.get(Object(plan), 'feature') ?? {}, 'version')),
      artifactDigest: ARTIFACT,
      manifestDigest: manifestDigestOf(plan),
      installedAt: '2026-12-04T10:00:00Z',
      origin: { kind: 'provider' },
      plan: null,
      problem: null,
    },
    installed: installedAs(ARTIFACT),
    pins: { catalog: digestJson(catalog), contract: digestJson(contract) },
    authorTurns: 0,
    maxAuthorTurns: 20,
    turns: [],
    draft: null,
    candidates: [],
  };
}

/** Applies a save like the control plane does (after its own CAS checks). */
export function applySave(
  conversation: AuthoringConversation,
  save: AuthoringSave,
  turnId?: string,
): AuthoringConversation {
  if (save.expectedVersion !== conversation.version) throw new Error('stale');
  const version = conversation.version + 1;
  const seq = conversation.turns.length;
  const turns: AuthoringTurnRecord[] = [
    ...conversation.turns,
    ...(save.message === null
      ? [{ seq, author: 'admin' as const, kind: save.reply.kind, body: save.reply.body, version }]
      : [
          {
            seq,
            author: 'admin' as const,
            kind: 'message',
            body: { text: save.message.text },
            version,
          },
          {
            seq: seq + 1,
            author: 'studio' as const,
            kind: save.reply.kind,
            body: save.reply.body,
            version,
          },
        ]),
  ];
  return {
    ...conversation,
    version,
    state: save.state,
    authorTurns: conversation.authorTurns + (save.message === null ? 0 : 1),
    turns: turnId === undefined ? turns : turns.map((turn) => Object.assign(turn, { turnId })),
    history: [
      ...(conversation.history ?? []),
      ...(turnId !== undefined && save.turn
        ? [
            {
              turnId,
              kind: save.turn.kind,
              version,
              changes: save.turn.changes,
              undoes: save.turn.undoes,
              undoable: save.turn.inverse !== null,
            },
          ]
        : []),
    ],
    draft: save.draft
      ? { version: (conversation.draft?.version ?? 0) + 1, ...save.draft }
      : conversation.draft,
  };
}
