/** One `eachform doctor` check's outcome, and the helpers that make one (`doctor-checks.ts`). */

import type { Code } from './codes.ts';
import { fixFor } from './codes.ts';

export type Status = 'ok' | 'warn' | 'fail' | 'skip';

/** One check's outcome. */
export interface Finding {
  readonly id: string;
  readonly status: Status;
  readonly detail: string;
  /** The integration level the check belongs to (0: every app). */
  readonly level: 0 | 1 | 2 | 3 | 4;
  /** Needs the control plane (skipped with `--offline`). */
  readonly controlPlane?: boolean;
  readonly code?: Code;
  readonly fix?: string;
}

export const ok = (id: string, level: Finding['level'], detail: string): Finding => ({
  id,
  status: 'ok',
  level,
  detail,
});
export const skip = (
  id: string,
  level: Finding['level'],
  detail: string,
  controlPlane = false,
): Finding => ({
  id,
  status: 'skip',
  level,
  detail,
  ...(controlPlane ? { controlPlane } : {}),
});
export function problem(
  status: 'warn' | 'fail',
  id: string,
  level: Finding['level'],
  code: Code,
  detail: string,
  fix: string = fixFor(code),
  controlPlane = false,
): Finding {
  return { id, status, level, detail, code, fix, ...(controlPlane ? { controlPlane } : {}) };
}
