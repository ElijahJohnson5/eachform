// The M5′ run report (docs/m5/run-<date>.md) from derived metrics: the §14 table per feature,
// the recorded cases (review, denial, rollback, reshape), the held-out request and the evidence
// behind every number (row ids and Console links).
import type { FeatureMetrics, PublicationOutcome, RunMetrics } from './recorder.ts';
import { TARGETS } from './recorder.ts';
import type { Opened, Seal } from './seal.ts';

export interface HeldOutResult {
  readonly expressible: 'pass' | 'fail';
  /** The primitive that limited it (required for a fail). */
  readonly limiting?: string;
}

export interface ReportInput {
  readonly title: string;
  readonly generatedAt: Date;
  readonly metrics: RunMetrics;
  readonly freezeFile: string;
  readonly model: string;
  /** Console base for evidence links, e.g. http://127.0.0.1:8005/orgs/acme/apps/fieldservice. */
  readonly consoleApp: string | undefined;
  readonly environment: string;
  readonly seal: Seal | undefined;
  readonly opened: Opened | undefined;
  readonly heldOut: HeldOutResult | undefined;
  /** Free-form notes (the rehearsal lists what was not expressible here). */
  readonly notes?: readonly string[];
}

const fmt = (value: number | undefined): string =>
  value === undefined
    ? 'not reached'
    : value < 120
      ? `${value} s`
      : `${(value / 60).toFixed(1)} min`;

const verdict = (value: number | undefined, target: number): string =>
  value === undefined ? 'n/a' : value <= target ? 'pass' : '**fail**';

const time = (date: Date | undefined): string =>
  date === undefined ? 'n/a' : date.toISOString().replace('.000Z', 'Z');

function outcomeText(p: PublicationOutcome): string {
  const what = p.kind === 'rollback' ? 'restore' : `publish${p.version ? ` ${p.version}` : ''}`;
  return `${what}: ${p.outcome} (${p.decidedBy})`;
}

function featureRow(m: FeatureMetrics): string {
  const turns = `${m.adminTurns}${m.directEdits > 0 ? ` + ${m.directEdits} edits` : ''}${
    m.clarifications > 0 ? `, ${m.clarifications} questions` : ''
  }`;
  const cells = [
    m.feature.name,
    `${fmt(m.previewSeconds)} (${verdict(m.previewSeconds, TARGETS.previewSeconds)})`,
    `${fmt(m.liveSeconds)} (${verdict(m.liveSeconds, TARGETS.liveSeconds)})`,
    turns,
    String(m.inPolicyProviderActions.length),
    String(m.reviewActions.length),
    m.hostChanges.length === 0 ? '0' : `**${m.hostChanges.join(', ')}**`,
    m.publications.map(outcomeText).join('; ') || 'not published',
  ];
  return `| ${cells.join(' | ')} |`;
}

function link(input: ReportInput, path: string, label: string): string {
  return input.consoleApp === undefined
    ? `\`${label}\``
    : `[${label}](${input.consoleApp}/environments/${input.environment}/${path})`;
}

function heldOutSection(input: ReportInput): string[] {
  const lines = ['## Held-out request', ''];
  if (input.seal === undefined) {
    lines.push('No request was sealed (`docs/m5/sealed/held-out.seal.json` is missing).');
    return lines;
  }
  lines.push(
    `Sealed ${input.seal.sealedAt} as \`${input.seal.digest}\` (${input.seal.bytes} bytes).`,
    input.opened === undefined
      ? 'Not opened yet.'
      : `Opened and verified against the seal at ${input.opened.openedAt}.`,
  );
  const after = input.opened?.openedAt;
  const made =
    after === undefined
      ? []
      : input.metrics.features.filter(
          (m) => m.firstPromptAt !== undefined && m.firstPromptAt >= new Date(after),
        );
  if (made.length > 0)
    lines.push(`Made after opening: ${made.map((m) => m.feature.name).join(', ')}.`);
  lines.push(
    '',
    input.heldOut === undefined
      ? 'Expressible: **not recorded yet** (`scripts/m5.sh report --held-out pass|fail --limiting "<primitive>"`).'
      : `Expressible: **${input.heldOut.expressible}**${
          input.heldOut.limiting ? `; limiting primitive: ${input.heldOut.limiting}` : ''
        }.`,
  );
  return lines;
}

/** The whole report as Markdown. */
export function renderReport(input: ReportInput): string {
  const { metrics } = input;
  const all = metrics.features;
  const reached = (pick: (m: FeatureMetrics) => number | undefined, target: number) =>
    all.length > 0 && all.every((m) => (pick(m) ?? Number.POSITIVE_INFINITY) <= target);
  const inPolicy = all.reduce((sum, m) => sum + m.inPolicyProviderActions.length, 0);
  const hostChanged =
    all.some((m) => m.hostChanges.length > 0) ||
    metrics.policyChanges.length > 0 ||
    metrics.contractChanges.length > 0 ||
    metrics.changedAtReport.length > 0;
  const lines: string[] = [
    `# ${input.title}`,
    '',
    `Generated ${time(input.generatedAt)} from the control plane's records by the M5′ recorder (\`tests/e2e/src/m5/recorder.ts\`). Freeze: \`${input.freezeFile}\`. Model: ${input.model}.`,
    '',
    '## §14 metrics',
    '',
    '| Metric | Target | Result |',
    '| --- | --- | --- |',
    `| First prompt → usable preview | ≤ 60 s | ${reached((m) => m.previewSeconds, TARGETS.previewSeconds) ? 'pass' : '**fail or incomplete**'} |`,
    `| First prompt → live (in policy) | ≤ 15 min | ${reached((m) => m.liveSeconds, TARGETS.liveSeconds) ? 'pass' : '**fail or incomplete**'} |`,
    `| Provider human actions for in-policy changes | 0 | ${inPolicy === 0 ? '0 (pass)' : `**${inPolicy}**`} |`,
    `| Host code, policy or engine changes per feature | 0 | ${hostChanged ? '**changed** (see below)' : '0 (pass)'} |`,
    `| Admin turns per feature | recorded | ${all.map((m) => `${m.feature.name}: ${m.adminTurns}`).join('; ') || 'none'} |`,
    `| Held-out request expressible | pass/fail | ${input.heldOut?.expressible ?? 'not recorded'} |`,
    '',
    '## Per feature',
    '',
    '| Feature | Prompt → preview | Prompt → live | Admin turns | Provider actions (in policy) | Review actions | Host/policy/engine changes | Policy outcomes |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...all.map(featureRow),
    '',
    '"Prompt → live" for a feature that needed review includes the time it waited for the provider.',
    '',
    '## Recorded cases',
    '',
  ];
  const cases: string[] = [];
  for (const m of all) {
    for (const p of m.publications) {
      if (p.outcome === 'review') {
        cases.push(
          `- **Routed to review**: ${m.feature.name} ${outcomeText(p)} — rules ${p.rules.join(', ') || 'default'}; request ${p.request === null ? 'none' : link(input, `reviews/${p.request}`, p.request)}.`,
        );
      } else if (p.outcome === 'deny') {
        cases.push(`- **Denied**: ${m.feature.name} ${outcomeText(p)} at ${time(p.at)}.`);
      } else if (p.kind === 'rollback') {
        cases.push(`- **Rollback**: ${m.feature.name} ${outcomeText(p)} at ${time(p.at)}.`);
      }
    }
  }
  for (const m of all) {
    for (const r of m.refusals) {
      cases.push(
        `- **Refused by Studio**: ${m.feature.name} at ${time(r.at)}: asked “${r.asked}”; Studio: “${r.said}”`,
      );
    }
  }
  lines.push(...(cases.length > 0 ? cases : ['None recorded.']), '');
  lines.push('## Provider actions', '');
  const setup = metrics.providerSetupActions;
  lines.push(
    setup.length === 0
      ? 'No provider person acted outside tenant features during the run.'
      : 'Provider person actions not tied to a tenant feature (expected: the reshape fixture install and disable):',
    '',
    ...setup.map(
      (e) =>
        `- ${time(e.createdAt)} ${e.action} on ${e.subjectType} \`${e.subjectId}\` by ${e.actorType} ${e.actor}`,
    ),
    ...all.flatMap((m) =>
      m.inPolicyProviderActions.map(
        (e) =>
          `- **In-policy change touched by a provider**: ${m.feature.name}: ${e.action} at ${time(e.createdAt)} by ${e.actorType} ${e.actor}`,
      ),
    ),
    '',
    '## Frozen host, policy and engine',
    '',
    metrics.changedAtReport.length === 0
      ? '- Every frozen part matches the freeze manifest at report time.'
      : `- **Changed since the freeze**: ${metrics.changedAtReport.join(', ')}.`,
    metrics.policyChanges.length === 0
      ? '- No publish policy revision after the freeze.'
      : `- **Policy revisions after the freeze**: ${metrics.policyChanges.map((r) => `${r.revision} (${r.preset}) at ${time(r.createdAt)}`).join(', ')}.`,
    metrics.contractChanges.length === 0
      ? '- No contract activation or catalog registration after the freeze.'
      : `- **Contract or catalog changes after the freeze**: ${metrics.contractChanges.map((c) => `${c.action} at ${time(c.createdAt)}`).join(', ')}.`,
    '',
    ...heldOutSection(input),
    '',
    '## Evidence',
    '',
    ...all.map(
      (m) =>
        `- ${m.feature.name} (\`${m.feature.slug}\`): first prompt ${time(m.firstPromptAt)}, first draft ${time(m.firstPreviewAt)}, live ${time(m.liveAt)}; ${m.conversations} conversation(s), ${m.turnsWithoutDraft} turn(s) without a draft, ${m.failedTurns} failed turn(s).`,
    ),
    '',
    'Times are row timestamps: `studio_conversations.created_at` (first prompt), `studio_conversation_drafts.created_at` (preview), the first `runtime.acknowledged` audit event (state active) at or above the first snapshot generation that installs the feature (live). Decisions are `publication_decisions`; person actions are `audit_events` by `user`, `user_token` or `operator` actors.',
  );
  if (input.notes && input.notes.length > 0) lines.push('', '## Notes', '', ...input.notes);
  return `${lines.join('\n')}\n`;
}
