// Steps of the M3 slice 5 suite (ADR-0022): build a guard plan with the real CLI, publish the
// result through the control plane (feature push, isolated build, approval), and the jobs the
// scenarios complete. The rollout steps are slice 4's (src/guard-rollout/steps.ts).
import { APP_ENV, eachform, FEATURE, prop } from '../guard-rollout/steps.ts';
import { capture, REPO, SUITES } from '../managed/stack.ts';

const FIELDOPS = `${REPO}apps/reference-field-service/eachform`;
export const PLANS = `${FIELDOPS}/plans/guards`;

/** What `eachform plan build` printed for a guard plan. */
export interface BuiltPlan {
  readonly dir: string;
  readonly plan: string;
  readonly rules: string;
  readonly source: string;
}

/** What the control plane made of it. */
export interface PublishedPlan extends BuiltPlan {
  readonly artifact: string;
  readonly manifest: string;
  readonly report: unknown;
}

const line = (stdout: string, pattern: RegExp): string => {
  const found = pattern.exec(stdout)?.[1];
  if (found === undefined) throw new Error(`plan build printed no ${pattern.source}:\n${stdout}`);
  return found;
};

/** `eachform plan build <plans/guards/name.plan.json> --acceptance <name.acceptance.json>`. */
export async function buildPlan(name: string, dir: string): Promise<BuiltPlan> {
  const result = await capture(
    process.execPath,
    [
      '--conditions=@eachform/source',
      `${REPO}packages/cli/src/bin.ts`,
      'plan',
      'build',
      `${PLANS}/${name}.plan.json`,
      '--catalog',
      `${FIELDOPS}/contracts/fieldservice.catalog.json`,
      '--contract',
      `${FIELDOPS}/contracts/fieldservice.contract.json`,
      '--acceptance',
      `${PLANS}/${name}.acceptance.json`,
      '--out',
      dir,
    ],
    { PATH: process.env['PATH'] ?? '' },
  );
  if (result.code !== 0) {
    throw new Error(`plan build exited ${result.code}:\n${result.stdout}${result.stderr}`);
  }
  return {
    dir,
    plan: line(result.stdout, /^plan (sha256:[0-9a-f]{64})$/m),
    rules: line(result.stdout, /^rules job\.beforeComplete (sha256:[0-9a-f]{64})$/m),
    source: line(result.stdout, /^source (sha256:[0-9a-f]{64}) /m),
  };
}

/**
 * The exact built directory through the control plane: the provider suite, push (the recorded
 * source digest must be the one plan build printed), the isolated build with the acceptance cases
 * and the suite, approval of that artifact. Returns the artifact and manifest digests and the build report.
 */
export async function publishPlan(
  built: BuiltPlan,
  suite: keyof typeof SUITES,
): Promise<PublishedPlan> {
  // The provider's behavioural suite for the rule this revision implements (ADR-0026): the build
  // runs it on the artifact and approval needs it to pass. A changed rule is a new suite revision.
  await eachform(
    'publisher',
    'suite',
    'push',
    SUITES[suite],
    '--app',
    'fieldservice',
    '--feature',
    FEATURE,
  );
  const draft = await eachform('engineer', 'feature', 'push', built.dir, '--app', 'fieldservice');
  if (draft['sourceDigest'] !== built.source) {
    throw new Error(`pushed source ${String(draft['sourceDigest'])}, plan build ${built.source}`);
  }
  const build = await eachform(
    'engineer',
    'build',
    'start',
    ...APP_ENV,
    '--feature',
    FEATURE,
    '--revision',
    String(draft['revision']),
    '--wait',
  );
  if (build['state'] !== 'succeeded') throw new Error(`build ${JSON.stringify(build)}`);
  const artifact = String(build['artifactDigest']);
  const status = await eachform('engineer', 'build', 'status', String(build['id']));
  const approved = await eachform(
    'publisher',
    'release',
    'approve',
    String(build['id']),
    '--digest',
    artifact,
    '--trust-root',
    `${REPO}target/dev-keys/trust-root.json`,
  );
  if (approved['artifactDigest'] !== artifact)
    throw new Error(`approved ${JSON.stringify(approved)}`);
  return {
    ...built,
    artifact,
    manifest: String(approved['manifestDigest']),
    report: prop(status, 'report'),
  };
}
