// Reads an M5′ run's rows from its control database (read-only queries) into `RunData`.
import { tenantRefusal } from '@eachform/authoring';
import type { TenantProblem } from '@eachform/authoring';
import { postgresTlsConfig } from '@eachform/server/tls';
import { Client, types } from 'pg';

import type { FrozenPart } from './freeze.ts';
import type { FrozenCheck, FreezeFacts, RunData } from './run-data.ts';

type Row = Record<string, unknown>;

/** The host's name, as the reference app gives it to Studio. */
const FIELDOPS = { provider: 'FieldOps' } as const;

/** A refusal's stored diagnostics (codes and severities only matter here). */
function problemsOf(value: unknown): TenantProblem[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown): TenantProblem[] => {
    if (typeof item !== 'object' || item === null) return [];
    const code: unknown = Reflect.get(item, 'code');
    const severity: unknown = Reflect.get(item, 'severity');
    if (typeof code !== 'string') return [];
    return [typeof severity === 'string' ? { code, severity } : { code }];
  });
}

/**
 * The control plane stores UTC in `timestamp without time zone` (oid 1114); pg would read it as
 * local time. Every other type keeps pg's own parser.
 */
const UTC_TIMESTAMPS = {
  getTypeParser: (oid: number, format?: 'text' | 'binary'): ((value: string) => unknown) =>
    oid === 1114 && format !== 'binary'
      ? (value: string) => new Date(`${value.replace(' ', 'T')}Z`)
      : // oxlint-disable-next-line typescript/no-unsafe-enum-assignment -- an oid from the server
        types.getTypeParser(oid, format ?? 'text'),
};

const date = (value: unknown): Date =>
  value instanceof Date ? value : new Date(typeof value === 'string' ? value : Number(value));
const text = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return `${value}`;
  }
  return value === null || value === undefined ? '' : JSON.stringify(value);
};

export interface QueryInput {
  readonly controlDatabaseUrl: string;
  /** The app/environment the run used (as `eachform:seed-dev` creates them). */
  readonly app: string;
  readonly environment: string;
  /** External id of the tenant whose admin runs Studio. */
  readonly tenant: string;
  readonly freeze: FreezeFacts;
  readonly frozenChecks: readonly FrozenCheck[];
  readonly changedAtReport: readonly FrozenPart[];
}

/** The rule ids a decision matched (`rules` holds ids, or objects with an `id`). */
export function ruleIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((rule) =>
    typeof rule === 'object' && rule !== null ? text(Reflect.get(rule, 'id')) : String(rule),
  );
}

export async function loadRunData(input: QueryInput): Promise<RunData> {
  const client = new Client({
    ...postgresTlsConfig(input.controlDatabaseUrl),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same parser shape
    types: UTC_TIMESTAMPS as unknown as typeof types,
  });
  await client.connect();
  const q = async (sql: string, values: unknown[] = []): Promise<Row[]> =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- pg rows are plain objects
    (await client.query(sql, values)).rows as Row[];
  try {
    const [env] = await q(
      `SELECT e.id FROM environments e JOIN applications a ON a.id = e.application_id
        WHERE a.slug = $1 AND e.name = $2`,
      [input.app, input.environment],
    );
    if (env === undefined) throw new Error(`no environment ${input.app}/${input.environment}`);
    const environment = text(env['id']);
    const features = await q(
      `SELECT f.id, f.slug, f.display_name, t.external_id AS owner
         FROM features f
         JOIN applications a ON a.id = f.application_id
         LEFT JOIN external_tenants t ON t.id = f.owner_tenant_id
        WHERE a.slug = $1 AND f.studio_fixture_key IS NULL`,
      [input.app],
    );
    const conversations = await q(
      `SELECT id, feature_id, created_at FROM studio_conversations WHERE environment_id = $1`,
      [environment],
    );
    const turns = await q(
      `SELECT t.conversation_id, t.author, t.kind, t.created_at,
              COALESCE(t.body->>'explanation', t.body->>'text', t.body->>'message', '') AS text,
              t.body->>'reason' AS reason, t.body->'diagnostics' AS diagnostics
         FROM studio_conversation_turns t
         JOIN studio_conversations c ON c.id = t.conversation_id
        WHERE c.environment_id = $1`,
      [environment],
    );
    const authoringTurns = await q(
      `SELECT t.conversation_id, t.kind, t.status, t.failure, t.created_at, t.updated_at
         FROM studio_authoring_turns t
         JOIN studio_conversations c ON c.id = t.conversation_id
        WHERE c.environment_id = $1`,
      [environment],
    );
    const drafts = await q(
      `SELECT d.conversation_id, d.version, d.created_at
         FROM studio_conversation_drafts d
         JOIN studio_conversations c ON c.id = d.conversation_id
        WHERE c.environment_id = $1`,
      [environment],
    );
    const requests = await q(
      `SELECT r.id, r.feature_id, t.external_id AS tenant, r.kind, a.version, r.state,
              r.created_at, r.decided_at
         FROM publication_requests r
         JOIN external_tenants t ON t.id = r.tenant_id
         JOIN artifacts a ON a.id = r.artifact_id
        WHERE r.environment_id = $1`,
      [environment],
    );
    const decisions = await q(
      `SELECT d.id, d.feature_id, d.publication_request_id, d.kind, d.outcome, d.rules,
              d.actor_kind, u.email, d.created_at
         FROM publication_decisions d
         LEFT JOIN users u ON u.id = d.decided_by
        WHERE d.environment_id = $1`,
      [environment],
    );
    const installations = await q(
      `SELECT i.id, i.feature_id, t.external_id AS tenant
         FROM installations i JOIN external_tenants t ON t.id = i.tenant_id
        WHERE i.environment_id = $1`,
      [environment],
    );
    const snapshots = await q(
      `SELECT generation, created_at, payload FROM deployment_snapshots
        WHERE environment_id = $1 ORDER BY generation`,
      [environment],
    );
    const audit = await q(
      `SELECT action, actor_type, actor_id, subject_type, subject_id, trace_id, current, created_at
         FROM audit_events WHERE environment_id = $1 AND created_at >= $2 ORDER BY created_at`,
      // The column is UTC without a zone: compare with the freeze time as UTC, not local time.
      [environment, input.freeze.recordedAt.toISOString().replace('Z', '')],
    );
    const policyRevisions = await q(
      `SELECT revision, digest, preset, created_at FROM publish_policy_revisions
        WHERE environment_id = $1 ORDER BY revision`,
      [environment],
    );
    return {
      tenant: input.tenant,
      freeze: input.freeze,
      features: features.map((row) => ({
        id: text(row['id']),
        slug: text(row['slug']),
        name: text(row['display_name']) || text(row['slug']),
        ownerTenant: row['owner'] === null ? undefined : text(row['owner']),
      })),
      conversations: conversations.map((row) => ({
        id: text(row['id']),
        featureId: text(row['feature_id']),
        createdAt: date(row['created_at']),
      })),
      turns: turns.map((row) => ({
        conversationId: text(row['conversation_id']),
        author: row['author'] === 'admin' ? 'admin' : 'studio',
        kind: text(row['kind']),
        // A refusal reads as the administrator read it in Studio, not the checker's words.
        text:
          row['kind'] === 'invalid'
            ? tenantRefusal(text(row['reason']), problemsOf(row['diagnostics']), FIELDOPS).text
            : text(row['text']),
        createdAt: date(row['created_at']),
      })),
      authoringTurns: authoringTurns.map((row) => ({
        conversationId: text(row['conversation_id']),
        kind: row['kind'] === 'edit' ? 'edit' : 'model',
        status:
          row['status'] === 'saved' ? 'saved' : row['status'] === 'failed' ? 'failed' : 'running',
        failure: row['failure'] === null ? null : text(row['failure']),
        createdAt: date(row['created_at']),
        updatedAt: date(row['updated_at']),
      })),
      drafts: drafts.map((row) => ({
        conversationId: text(row['conversation_id']),
        version: Number(row['version']),
        createdAt: date(row['created_at']),
      })),
      requests: requests.map((row) => ({
        id: text(row['id']),
        featureId: text(row['feature_id']),
        tenant: text(row['tenant']),
        kind: text(row['kind']),
        version: text(row['version']),
        state: text(row['state']),
        createdAt: date(row['created_at']),
        decidedAt: row['decided_at'] === null ? null : date(row['decided_at']),
      })),
      decisions: decisions.map((row) => ({
        id: text(row['id']),
        featureId: text(row['feature_id']),
        requestId:
          row['publication_request_id'] === null ? null : text(row['publication_request_id']),
        kind: text(row['kind']),
        outcome:
          row['outcome'] === 'permit' ? 'permit' : row['outcome'] === 'deny' ? 'deny' : 'review',
        rules: ruleIds(row['rules']),
        actorKind: row['actor_kind'] === 'user' ? 'user' : 'policy',
        decidedBy: row['email'] === null ? null : text(row['email']),
        createdAt: date(row['created_at']),
      })),
      installations: installations.map((row) => ({
        id: text(row['id']),
        featureId: text(row['feature_id']),
        tenant: text(row['tenant']),
      })),
      snapshots: snapshots.map((row) => {
        const payload = row['payload'];
        const listed =
          typeof payload === 'object' && payload !== null
            ? Reflect.get(payload, 'installations')
            : undefined;
        return {
          generation: Number(row['generation']),
          createdAt: date(row['created_at']),
          installations: (Array.isArray(listed) ? listed : []).map((item: unknown) => ({
            tenant: text(
              typeof item === 'object' && item !== null ? Reflect.get(item, 'tenant') : '',
            ),
            feature: text(
              typeof item === 'object' && item !== null ? Reflect.get(item, 'feature') : '',
            ),
          })),
        };
      }),
      acks: audit
        .filter((row) => row['action'] === 'runtime.acknowledged')
        .map((row) => {
          const current = row['current'];
          const field = (key: string): unknown =>
            typeof current === 'object' && current !== null ? Reflect.get(current, key) : undefined;
          const generation = field('generation');
          return {
            createdAt: date(row['created_at']),
            state: text(field('state')),
            generation: typeof generation === 'number' ? generation : null,
          };
        }),
      humanAudit: audit
        .filter((row) => ['user', 'user_token', 'operator'].includes(text(row['actor_type'])))
        .map((row) => ({
          action: text(row['action']),
          actorType: text(row['actor_type']),
          actor: text(row['actor_id']),
          subjectType: text(row['subject_type']),
          subjectId: text(row['subject_id']),
          trace: text(row['trace_id']),
          createdAt: date(row['created_at']),
        })),
      policyRevisions: policyRevisions.map((row) => ({
        revision: Number(row['revision']),
        digest: text(row['digest']),
        preset: text(row['preset']),
        createdAt: date(row['created_at']),
      })),
      contractChanges: audit
        .filter(
          (row) => row['action'] === 'contract.activated' || row['action'] === 'catalog.registered',
        )
        .map((row) => ({ action: text(row['action']), createdAt: date(row['created_at']) })),
      frozenChecks: input.frozenChecks,
      changedAtReport: input.changedAtReport,
    };
  } finally {
    await client.end();
  }
}
