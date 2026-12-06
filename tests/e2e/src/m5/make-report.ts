// Produces an M5′ report from a run's control database, its freeze manifest and its frozen-host
// checks: re-measures the frozen parts, loads the recorded rows, derives the metrics, renders.
import { mkdirSync } from 'node:fs';
import { dirname, relative } from 'node:path';

import { APP, ENVIRONMENT, ORG, REPO } from '../managed/stack.ts';
import { writeDoc } from './doc-file.ts';
import { readChecks } from './freeze-record.ts';
import { changedParts, partDigests } from './freeze.ts';
import { readFreeze } from './manifest.ts';
import { loadRunData } from './queries.ts';
import type { RunMetrics } from './recorder.ts';
import { deriveMetrics } from './recorder.ts';
import type { HeldOutResult } from './report.ts';
import { renderReport } from './report.ts';
import { readOpened, readSeal } from './seal.ts';

export interface MakeReportInput {
  readonly title: string;
  readonly controlDatabaseUrl: string;
  readonly freezeFile: string;
  readonly checksFile: string;
  readonly managementUrl: string | undefined;
  readonly out: string;
  readonly heldOut?: HeldOutResult;
  readonly sealFile?: string;
  readonly openedFile?: string;
  readonly notes?: readonly string[];
}

export async function makeReport(input: MakeReportInput): Promise<RunMetrics> {
  const freeze = readFreeze(input.freezeFile);
  const now = await partDigests();
  const data = await loadRunData({
    controlDatabaseUrl: input.controlDatabaseUrl,
    app: APP,
    environment: ENVIRONMENT,
    tenant: 'tenant-a',
    freeze: {
      recordedAt: new Date(freeze.recordedAt),
      parts: freeze.parts,
      policyDigest: freeze.policy.digest,
      model: `${freeze.model.kind}: ${freeze.model.id}`,
    },
    frozenChecks: readChecks(input.checksFile),
    changedAtReport: changedParts(freeze.parts, now),
  });
  const metrics = deriveMetrics(data);
  mkdirSync(dirname(input.out), { recursive: true });
  writeDoc(
    input.out,
    renderReport({
      title: input.title,
      generatedAt: new Date(),
      metrics,
      freezeFile: relative(REPO, input.freezeFile),
      model:
        freeze.model.kind === freeze.model.id
          ? freeze.model.kind
          : `${freeze.model.kind} (${freeze.model.id})`,
      consoleApp:
        input.managementUrl === undefined
          ? undefined
          : `${input.managementUrl}/orgs/${ORG}/apps/${APP}`,
      environment: ENVIRONMENT,
      seal: readSeal(input.sealFile),
      opened: readOpened(input.openedFile),
      heldOut: input.heldOut,
      ...(input.notes ? { notes: input.notes } : {}),
    }),
  );
  return metrics;
}
