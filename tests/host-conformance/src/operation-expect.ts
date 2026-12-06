/**
 * Expectations of operation cases: {@link expectationOf} turns what the TS SDK did into a case's
 * `expect` (fresh values masked as placeholders; the generator writes it), and
 * {@link operationProblems} checks what an SDK did against a stored `expect`.
 */

import { canonicalBytes } from '@eachform/protocol';
import { bodySha256Hex, sign, signingString } from '@eachform/protocol/signing';

import type {
  ExpectedRequest,
  OperationCase,
  OperationExpect,
  OperationSuite,
  StoreState,
} from './fixtures.ts';
import { registrations } from './fixtures.ts';
import type { Observed } from './operations.ts';
import { isEpochMs, mask, mismatches, substitute } from './placeholders.ts';
import type { Bindings } from './placeholders.ts';
import type { ReceivedRequest } from './scripted-runtime.ts';

/** The request headers a case records: these, plus every `x-eachform-*` header. */
const RECORDED_HEADERS: ReadonlySet<string> = new Set(['accept', 'content-type']);
/** Fresh per request, so recorded as placeholders. */
const FRESH_HEADERS: Readonly<Record<string, string>> = {
  'x-eachform-timestamp': '<timestamp>',
  'x-eachform-nonce': '<nonce>',
  'x-eachform-signature': '<signature>',
};

/** Diagnostic ids are fresh per answer (the response's and each panel's). */
const DIAGNOSTIC_IDS: ReadonlyMap<string, string> = new Map([['diagnosticId', '<diagnosticId>']]);
/** Free-text diagnostics for logs; each SDK words them its own way. */
const DETAILS: ReadonlyMap<string, string> = new Map([['detail', '<any>']]);
/** An action audit event's fresh members: its diagnostic id and how long the call took. */
const ACTION_AUDIT: ReadonlyMap<string, string> = new Map([
  ['diagnosticId', '<diagnosticId>'],
  ['durationMs', '<any>'],
]);

function header(request: ReceivedRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value.join(', ') : value;
}

function bodyJson(request: ReceivedRequest): unknown {
  return request.body.length === 0 ? undefined : JSON.parse(request.body.toString('utf8'));
}

/** Placeholders for the trace ids of one case, in the order the SDK used them. */
const TRACE_IDS = ['<traceId>', '<traceId2>', '<traceId3>'] as const;

/** Every `traceId` member value in `value` (a signed body's `context.traceId`, a problem's). */
function traceIdsIn(value: unknown, out: string[]): string[] {
  if (Array.isArray(value)) {
    for (const item of value) traceIdsIn(item, out);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'traceId' && typeof item === 'string' && /^[0-9a-f]{32}$/u.test(item)) {
        if (!out.includes(item)) out.push(item);
      } else {
        traceIdsIn(item, out);
      }
    }
  }
  return out;
}

/** Every number in `value`, at any depth. */
function numbersIn(value: unknown, out: Set<number>): Set<number> {
  if (typeof value === 'number') out.add(value);
  else if (Array.isArray(value)) for (const item of value) numbersIn(item, out);
  else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) numbersIn(item, out);
  }
  return out;
}

/**
 * Unix times in milliseconds in `observed` that no input of the case holds: the SDK took them
 * from its clock (an idempotency entry's `expiresAt`, a journal's lease).
 */
function freshEpochs(test: OperationCase, observed: unknown): Set<number> {
  const { expect: _expect, ...inputs } = test;
  const known = numbersIn(inputs, new Set());
  return new Set([...numbersIn(observed, new Set())].filter((n) => isEpochMs(n) && !known.has(n)));
}

/** Every string in `value`, at any depth. */
function stringsIn(value: unknown, out: Set<string>): Set<string> {
  if (typeof value === 'string') out.add(value);
  else if (Array.isArray(value)) for (const item of value) stringsIn(item, out);
  else if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) stringsIn(item, out);
  }
  return out;
}

const INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$/u;
const DAY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u;

/**
 * Instants and days in `observed` that no input of the case holds: the SDK took them from its
 * clock (a record's `createdAt`, an audit event's `at`, a panel's `now.today`).
 */
function freshTimes(test: OperationCase, observed: unknown, into: Map<string, string>): void {
  const { expect: _expect, ...inputs } = test;
  const known = stringsIn(registrations(test.registrations), stringsIn(inputs, new Set()));
  for (const value of stringsIn(observed, new Set())) {
    if (known.has(value)) continue;
    if (INSTANT.test(value)) into.set(value, '<instant>');
    else if (DAY.test(value)) into.set(value, '<day>');
  }
}

/** The request signature under the suite's fixed vector, for a request with `json` as body. */
export function vectorSignature(
  suite: OperationSuite,
  method: string,
  path: string,
  json: unknown,
  text?: string,
): string {
  const vector = suite.signatureVector;
  const body =
    text !== undefined
      ? Buffer.from(text, 'utf8')
      : json === undefined
        ? new Uint8Array(0)
        : canonicalBytes(substitute(json, new Map([['<traceId>', vector.traceId]])));
  const secret = Uint8Array.from(Buffer.from(suite.server.runtime.secret, 'hex'));
  return sign(
    secret,
    signingString(method, path, vector.timestamp, vector.nonce, bodySha256Hex(body)),
  );
}

/** What the case's `expect` should be, from what the TS SDK did. */
export function expectationOf(
  suite: OperationSuite,
  test: OperationCase,
  observed: Observed,
): OperationExpect {
  const replacements = new Map<string, string>();
  const fixedTraceId = 'guard' in test.call ? test.call.guard.traceId : undefined;
  // Trace ids in the order the SDK used them: the requests it sent, then what it answered.
  const traceIds = traceIdsIn(
    [
      observed.requests.map((request) => bodyJson(request)),
      observed.decision,
      observed.response?.json,
      observed.result,
      observed.audit,
      observed.actionAudit,
    ],
    [],
  ).filter((traceId) => traceId !== fixedTraceId);
  traceIds.forEach((traceId, index) => {
    const placeholder = TRACE_IDS[index];
    if (placeholder === undefined) throw new Error(`${test.name}: more than 3 trace ids`);
    replacements.set(traceId, placeholder);
  });
  freshTimes(
    test,
    [
      observed.response?.json,
      observed.result,
      observed.store,
      observed.audit,
      observed.actionAudit,
    ],
    replacements,
  );
  const epochs = freshEpochs(test, [observed.store, observed.result]);

  const runtimeRequests = observed.requests.map((request): ExpectedRequest => {
    const headers: Record<string, string> = {};
    for (const name of Object.keys(request.headers).toSorted()) {
      const value = header(request, name);
      if (value === undefined) continue;
      if (RECORDED_HEADERS.has(name) || name.startsWith('x-eachform-')) {
        headers[name] = FRESH_HEADERS[name] ?? value;
      }
    }
    const parsed = bodyJson(request);
    const json = mask(parsed, replacements);
    // A body that is not canonical JSON is recorded as it is, too (a readiness request).
    const canonical =
      parsed === undefined || Buffer.from(canonicalBytes(parsed)).equals(request.body);
    const text = canonical ? undefined : request.body.toString('utf8');
    const signed = headers['x-eachform-signature'] !== undefined;
    return {
      method: request.method,
      path: request.path,
      headers,
      ...(json === undefined ? {} : { json }),
      ...(text === undefined ? {} : { text }),
      ...(signed
        ? { signature: vectorSignature(suite, request.method, request.path, json, text) }
        : {}),
    };
  });

  const expect: { -readonly [K in keyof OperationExpect]: OperationExpect[K] } = {
    runtimeRequests,
  };
  if (observed.response) {
    const { status, headers, json } = observed.response;
    expect.response = { status, headers, json: mask(json, replacements, DIAGNOSTIC_IDS) };
  }
  if (observed.decision !== undefined) {
    expect.decision = mask(observed.decision, replacements, DETAILS);
  }
  if (observed.health !== undefined) {
    const members = new Map([...DETAILS, ['latencyMs', '<any>']]);
    expect.health = mask(observed.health, replacements, members);
  }
  if (observed.refresh !== undefined) {
    const rejected =
      typeof observed.refresh === 'object' &&
      observed.refresh !== null &&
      Reflect.get(observed.refresh, 'outcome') === 'rejected';
    // A rejection's detail is the signature or binding error code; other details are diagnostics.
    expect.refresh = mask(observed.refresh, replacements, rejected ? new Map() : DETAILS);
  }
  if (observed.result !== undefined) {
    // A readiness failure's detail is a diagnostic; every other result member is pinned.
    const members =
      'attestGuardReadiness' in test.call
        ? new Map([...DIAGNOSTIC_IDS, ...DETAILS])
        : DIAGNOSTIC_IDS;
    expect.result = mask(observed.result, replacements, members, epochs);
  }
  if (observed.store !== undefined) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the same shape, masked
    expect.store = mask(observed.store, replacements, new Map(), epochs) as StoreState;
    expect.audit = (observed.audit ?? []).map((event) => mask(event, replacements));
    const actionAudit = observed.actionAudit ?? [];
    if (actionAudit.length > 0) {
      expect.actionAudit = actionAudit.map((event) => mask(event, replacements, ACTION_AUDIT));
    }
  }
  return expect;
}

function requestProblems(
  suite: OperationSuite,
  expected: ExpectedRequest,
  actual: ReceivedRequest,
  bindings: Bindings,
  at: string,
): string[] {
  const problems: string[] = [];
  if (actual.method !== expected.method || actual.path !== expected.path) {
    problems.push(
      `${at}: ${actual.method} ${actual.path}, expected ${expected.method} ${expected.path}`,
    );
  }
  for (const [name, value] of Object.entries(expected.headers)) {
    problems.push(...mismatches(value, header(actual, name), bindings, `${at} header ${name}`));
  }
  for (const name of Object.keys(actual.headers)) {
    if (name.startsWith('x-eachform-') && !Object.hasOwn(expected.headers, name)) {
      problems.push(`${at}: unexpected header ${name}`);
    }
  }
  if (header(actual, 'content-encoding') !== undefined) problems.push(`${at}: content-encoding`);
  if (expected.json === undefined) {
    if (actual.body.length > 0) problems.push(`${at}: expected no body`);
  } else {
    const parsed = bodyJson(actual);
    problems.push(...mismatches(expected.json, parsed, bindings, `${at} body`));
    if (expected.text !== undefined) {
      if (!Buffer.from(expected.text, 'utf8').equals(actual.body)) {
        problems.push(`${at}: body bytes are not the expected text`);
      }
    } else {
      const exact = canonicalBytes(substitute(expected.json, bindings));
      if (!Buffer.from(exact).equals(actual.body)) {
        problems.push(`${at}: body bytes are not the canonical JSON of the expected body`);
      }
    }
  }
  if (expected.headers['x-eachform-signature'] !== undefined) {
    if (!actual.verified) problems.push(`${at}: signature does not verify`);
    const vector = vectorSignature(
      suite,
      expected.method,
      expected.path,
      expected.json,
      expected.text,
    );
    if (expected.signature !== vector) {
      problems.push(`${at}: the case's signature is not the vector signature ${vector}`);
    }
  }
  return problems;
}

/** Everything in which `observed` differs from `test.expect`; empty when it conforms. */
export function operationProblems(
  suite: OperationSuite,
  test: OperationCase,
  observed: Observed,
): string[] {
  const expect = test.expect;
  if (expect === undefined) return ['no expectation: run the generator'];
  const bindings: Bindings = new Map();
  const problems: string[] = [];
  if (observed.unexpected > 0) problems.push(`${observed.unexpected} unscripted runtime requests`);
  if (observed.requests.length !== expect.runtimeRequests.length) {
    problems.push(
      `${observed.requests.length} runtime requests, expected ${expect.runtimeRequests.length}`,
    );
  }
  expect.runtimeRequests.forEach((expected, index) => {
    const actual = observed.requests[index];
    if (actual) {
      problems.push(...requestProblems(suite, expected, actual, bindings, `request ${index}`));
    }
  });
  if (expect.response !== undefined) {
    const actual = observed.response;
    if (actual === undefined) {
      problems.push('no response');
    } else {
      problems.push(...mismatches(expect.response.status, actual.status, bindings, 'status'));
      for (const [name, value] of Object.entries(expect.response.headers)) {
        problems.push(...mismatches(value, actual.headers[name], bindings, `header ${name}`));
      }
      problems.push(...mismatches(expect.response.json, actual.json, bindings, 'body'));
    }
  }
  const keys = ['decision', 'health', 'refresh', 'result', 'store', 'audit'] as const;
  for (const key of keys) {
    if (expect[key] !== undefined || observed[key] !== undefined) {
      problems.push(...mismatches(expect[key], observed[key], bindings, key));
    }
  }
  // Recorded only when the sink received events (most cases with a store run no action).
  const actionAudit = observed.actionAudit ?? [];
  if (expect.actionAudit !== undefined || actionAudit.length > 0) {
    problems.push(...mismatches(expect.actionAudit ?? [], actionAudit, bindings, 'actionAudit'));
  }
  return problems;
}
