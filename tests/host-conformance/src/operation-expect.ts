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
} from './fixtures.ts';
import type { Observed } from './operations.ts';
import { mask, mismatches, substitute } from './placeholders.ts';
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

function header(request: ReceivedRequest, name: string): string | undefined {
  const value = request.headers[name];
  return Array.isArray(value) ? value.join(', ') : value;
}

function bodyJson(request: ReceivedRequest): unknown {
  return request.body.length === 0 ? undefined : JSON.parse(request.body.toString('utf8'));
}

/** The trace id the SDK sent (a signed body's `context.traceId`), if any. */
function sentTraceId(requests: readonly ReceivedRequest[]): string | undefined {
  for (const request of requests) {
    const body = request.body.length === 0 ? undefined : bodyJson(request);
    const context: unknown =
      typeof body === 'object' && body !== null ? Reflect.get(body, 'context') : undefined;
    const traceId: unknown =
      typeof context === 'object' && context !== null ? Reflect.get(context, 'traceId') : undefined;
    if (typeof traceId === 'string') return traceId;
  }
  return undefined;
}

/** The request signature under the suite's fixed vector, for a request with `json` as body. */
export function vectorSignature(
  suite: OperationSuite,
  method: string,
  path: string,
  json: unknown,
): string {
  const vector = suite.signatureVector;
  const body =
    json === undefined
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
  const traceId =
    sentTraceId(observed.requests) ??
    (typeof observed.decision === 'object' && observed.decision !== null
      ? Reflect.get(observed.decision, 'traceId')
      : undefined);
  if (typeof traceId === 'string' && traceId !== fixedTraceId)
    replacements.set(traceId, '<traceId>');

  const runtimeRequests = observed.requests.map((request): ExpectedRequest => {
    const headers: Record<string, string> = {};
    for (const name of Object.keys(request.headers).toSorted()) {
      const value = header(request, name);
      if (value === undefined) continue;
      if (RECORDED_HEADERS.has(name) || name.startsWith('x-eachform-')) {
        headers[name] = FRESH_HEADERS[name] ?? value;
      }
    }
    const json = mask(bodyJson(request), replacements);
    const signed = headers['x-eachform-signature'] !== undefined;
    return {
      method: request.method,
      path: request.path,
      headers,
      ...(json === undefined ? {} : { json }),
      ...(signed ? { signature: vectorSignature(suite, request.method, request.path, json) } : {}),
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
    const exact = canonicalBytes(substitute(expected.json, bindings));
    if (!Buffer.from(exact).equals(actual.body)) {
      problems.push(`${at}: body bytes are not the canonical JSON of the expected body`);
    }
  }
  if (expected.headers['x-eachform-signature'] !== undefined) {
    if (!actual.verified) problems.push(`${at}: signature does not verify`);
    const vector = vectorSignature(suite, expected.method, expected.path, expected.json);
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
  for (const key of ['decision', 'health', 'refresh'] as const) {
    if (expect[key] !== undefined || observed[key] !== undefined) {
      problems.push(...mismatches(expect[key], observed[key], bindings, key));
    }
  }
  return problems;
}
