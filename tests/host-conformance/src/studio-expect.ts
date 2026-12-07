/**
 * Expectations of Studio relay cases (`studio.json`): {@link studioExpectation} turns what the TS
 * SDK did into a case's `expect` (fresh values masked as placeholders), and
 * {@link studioProblems} checks what an SDK did against it.
 */

import { mask, mismatches } from './placeholders.ts';
import type { StudioCase, StudioExpect, StudioObserved } from './studio.ts';

/** Fresh per request: a session exchange's nonce, a panel's diagnostic id. */
const FRESH: ReadonlyMap<string, string> = new Map([
  ['nonce', '<any>'],
  ['diagnosticId', '<diagnosticId>'],
]);

function isObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `turnId` members the relay made up itself (not the browser's) as `<any>`. */
function maskTurnIds(value: unknown, known: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => maskTurnIds(item, known));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      key === 'turnId' && typeof item === 'string' && !known.has(item)
        ? '<any>'
        : maskTurnIds(item, known),
    ]),
  );
}

/** The turn ids the browser named: in the path, or the body's `turnId`. */
function browserTurnIds(test: StudioCase): ReadonlySet<string> {
  const body = test.call.json;
  const turnId = isObject(body) ? body['turnId'] : undefined;
  const named = test.call.path.split(/[/?]/u);
  return new Set(typeof turnId === 'string' ? [...named, turnId] : named);
}

/** The `expect` of a case from what the TS SDK did. */
export function studioExpectation(test: StudioCase, observed: StudioObserved): StudioExpect {
  const known = browserTurnIds(test);
  const masked = (value: unknown) => maskTurnIds(mask(value, new Map(), FRESH), known);
  return {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- masked JSON of the same shape
    response: masked(observed.response) as StudioExpect['response'],
    controlPlaneRequests: observed.controlPlaneRequests.map(masked),
    engineCalls: observed.engineCalls.map(masked),
  };
}

/** Where `observed` differs from the case's `expect`; empty when it conforms. */
export function studioProblems(test: StudioCase, observed: StudioObserved): string[] {
  if (!test.expect) return ['no expect: run the generator'];
  const problems = mismatches(
    test.expect,
    {
      response: observed.response,
      controlPlaneRequests: observed.controlPlaneRequests,
      engineCalls: observed.engineCalls,
    },
    new Map(),
  );
  return observed.unexpected > 0
    ? [...problems, `${observed.unexpected} unscripted control-plane request(s)`]
    : problems;
}
