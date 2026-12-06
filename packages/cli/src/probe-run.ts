/**
 * One way to ask the app's server what it registered, whatever language it is in: the module
 * probe (`probe.ts`) for a TS server module, the command probe (`probe-command.ts`) for a
 * command. Both answer a `ProbeResult`; `doctor`, `check`, `contracts sync` and `dev` use only
 * this.
 */

import type { Code } from './codes.ts';
import { runCommandProbe } from './probe-command.ts';
import { runModuleProbe } from './probe.ts';
import type { ProbeRequest, ProbeResult } from './probe.ts';

/** Runs the probe `request.source` names. Never throws. */
export function runProbe(request: ProbeRequest): Promise<ProbeResult> {
  return request.source.kind === 'command'
    ? runCommandProbe(request, request.source.command)
    : runModuleProbe(request, request.source.path);
}

/** The code of a failed probe: the module did not load, or the command failed or answered badly. */
export function probeFailureCode(result: Extract<ProbeResult, { ok: false }>): Code {
  switch (result.stage) {
    case 'command':
      return 'EF0124';
    case 'answer':
      return 'EF0125';
    default:
      return 'EF0121';
  }
}
