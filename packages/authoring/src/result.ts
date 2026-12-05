/**
 * The authoring adapter's output contract (ADR-0023). Model output is untrusted: whatever an
 * adapter returns is parsed here, strictly, before anything else looks at it. One flat envelope
 * (no recursion, so a model API's structured-output mode can enforce its shape) carries exactly
 * one of three results:
 *
 * - `clarify`: one question (`message`), with up to eight `options` when the answer is one of a
 *   known set (`about: "role"` options must be roles the catalog declares; the engine checks);
 * - `plan`: a draft FeaturePlan as JSON text (`planJson`) with a plain-language `message`
 *   summary and `notes` (assumptions, and parts of the request it left out and why);
 * - `unsupported`: why the request cannot be built with the catalog (`message`), what was asked
 *   (`notes`), and optional supported alternatives (`options`).
 *
 * The plan inside is still only a proposal: the plan checker validates it before it is saved or
 * rendered.
 */

/** Longest plan text accepted (the plan schema's own pre-parse limit). */
export const MAX_PLAN_BYTES: number = 64 * 1024;
const MAX_MESSAGE = 1200;
const MAX_NOTE = 300;
const MAX_LABEL = 120;
const MAX_ITEMS = 8;
const OPTION_VALUE = /^[a-z0-9][a-z0-9_.:-]{0,63}$/;
/** Control, bidi and invisible characters a message must not carry (as protocol descriptions). */
const HIDDEN =
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what it refuses
  /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/u;

export type ResultKind = 'clarify' | 'plan' | 'unsupported';
export type ClarifyAbout = 'role' | 'value' | 'other' | 'none';

export interface ResultOption {
  readonly value: string;
  readonly label: string;
}

/** The envelope as an adapter must return it (every member present). */
export interface AuthoringEnvelope {
  readonly kind: ResultKind;
  readonly message: string;
  readonly about: ClarifyAbout;
  readonly options: readonly ResultOption[];
  readonly planJson: string;
  readonly notes: readonly string[];
}

export type AuthoringResult =
  | {
      readonly kind: 'clarify';
      readonly question: string;
      readonly about: Exclude<ClarifyAbout, 'none'>;
      readonly options: readonly ResultOption[];
    }
  | {
      readonly kind: 'plan';
      readonly summary: string;
      readonly plan: Readonly<Record<string, unknown>>;
      readonly notes: readonly string[];
    }
  | {
      readonly kind: 'unsupported';
      readonly explanation: string;
      readonly requested: readonly string[];
      readonly alternatives: readonly ResultOption[];
    };

export type ParsedResult =
  | { readonly ok: true; readonly result: AuthoringResult }
  | { readonly ok: false; readonly problems: readonly string[] };

/**
 * JSON Schema of the envelope, for a model API's structured-output mode. Lengths and the
 * kind-specific rules are checked by {@link parseAuthoringResult} (structured outputs do not
 * enforce string lengths).
 */
export const ENVELOPE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'message', 'about', 'options', 'planJson', 'notes'],
  properties: {
    kind: { type: 'string', enum: ['clarify', 'plan', 'unsupported'] },
    message: { type: 'string' },
    about: { type: 'string', enum: ['role', 'value', 'other', 'none'] },
    options: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['value', 'label'],
        properties: { value: { type: 'string' }, label: { type: 'string' } },
      },
    },
    planJson: { type: 'string' },
    notes: { type: 'array', items: { type: 'string' } },
  },
} as const;

const ENVELOPE_KEYS = ENVELOPE_SCHEMA.required;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A plain-text string within `max` code units and without hidden characters. */
function text(value: unknown, max: number, what: string, problems: string[], min = 1): string {
  if (typeof value !== 'string') {
    problems.push(`${what} must be a string`);
    return '';
  }
  if (value.trim().length < min || value.length > max) {
    problems.push(`${what} must be ${min} to ${max} characters`);
  } else if (HIDDEN.test(value)) {
    problems.push(`${what} contains control or invisible characters`);
  }
  return value.trim();
}

function strings(value: unknown, what: string, problems: string[]): string[] {
  if (!Array.isArray(value) || value.length > MAX_ITEMS) {
    problems.push(`${what} must be an array of at most ${MAX_ITEMS} strings`);
    return [];
  }
  return value.map((item, index) => text(item, MAX_NOTE, `${what}[${index}]`, problems));
}

function options(value: unknown, problems: string[]): ResultOption[] {
  if (!Array.isArray(value) || value.length > MAX_ITEMS) {
    problems.push(`options must be an array of at most ${MAX_ITEMS} options`);
    return [];
  }
  const seen = new Set<string>();
  return value.map((item, index) => {
    const keys = isRecord(item) ? Object.keys(item).toSorted() : [];
    if (!isRecord(item) || keys.join(',') !== 'label,value') {
      problems.push(`options[${index}] must be exactly { value, label }`);
      return { value: '', label: '' };
    }
    const optionValue = item['value'];
    if (typeof optionValue !== 'string' || !OPTION_VALUE.test(optionValue)) {
      problems.push(`options[${index}].value must be a lower-case identifier`);
    } else if (seen.has(optionValue)) {
      problems.push(`options[${index}].value repeats ${optionValue}`);
    }
    if (typeof optionValue === 'string') seen.add(optionValue);
    const label = text(item['label'], MAX_LABEL, `options[${index}].label`, problems);
    return { value: typeof optionValue === 'string' ? optionValue : '', label };
  });
}

/** The plan in `planJson`: an object within the plan size limit, or a problem. */
function planOf(value: unknown, problems: string[]): Record<string, unknown> | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    problems.push('planJson must hold the draft plan as JSON text');
    return undefined;
  }
  if (new TextEncoder().encode(value).byteLength > MAX_PLAN_BYTES) {
    problems.push(`planJson is larger than ${MAX_PLAN_BYTES} bytes`);
    return undefined;
  }
  let plan: unknown;
  try {
    plan = JSON.parse(value);
  } catch {
    problems.push('planJson is not valid JSON');
    return undefined;
  }
  if (!isRecord(plan)) {
    problems.push('planJson must be a JSON object (a FeaturePlan)');
    return undefined;
  }
  return { ...plan };
}

/**
 * Parses an adapter's output. Every member of the envelope must be present and nothing else;
 * members a kind does not use must be empty (`""`, `[]`, `about: "none"`).
 */
export function parseAuthoringResult(value: unknown): ParsedResult {
  const problems: string[] = [];
  if (!isRecord(value)) return { ok: false, problems: ['the result must be a JSON object'] };
  const keys = Object.keys(value).toSorted();
  const expected = [...ENVELOPE_KEYS].toSorted();
  if (keys.join(',') !== expected.join(',')) {
    return {
      ok: false,
      problems: [`the result must have exactly the members ${expected.join(', ')}`],
    };
  }
  const { kind, about, planJson } = value;
  const message = text(value['message'], MAX_MESSAGE, 'message', problems);
  const notes = strings(value['notes'], 'notes', problems);
  const choices = options(value['options'], problems);
  if (about !== 'role' && about !== 'value' && about !== 'other' && about !== 'none') {
    problems.push('about must be role, value, other or none');
  }
  const unused = (member: string, empty: boolean): void => {
    if (!empty) problems.push(`${member} must be empty for a ${String(kind)} result`);
  };

  switch (kind) {
    case 'clarify': {
      unused('planJson', planJson === '');
      unused('notes', notes.length === 0);
      if (about === 'none')
        problems.push('a clarify result says what it asks about (role, value or other)');
      if ((about === 'role' || about === 'value') && choices.length < 2) {
        problems.push('a question about a role or value offers at least two options');
      }
      if (problems.length > 0) return { ok: false, problems };
      return {
        ok: true,
        result: {
          kind,
          question: message,
          about: about === 'role' || about === 'value' ? about : 'other',
          options: choices,
        },
      };
    }
    case 'plan': {
      unused('options', choices.length === 0);
      unused('about', about === 'none');
      const plan = planOf(planJson, problems);
      if (problems.length > 0 || !plan) return { ok: false, problems };
      return { ok: true, result: { kind, summary: message, plan, notes } };
    }
    case 'unsupported': {
      unused('planJson', planJson === '');
      unused('about', about === 'none');
      if (problems.length > 0) return { ok: false, problems };
      return {
        ok: true,
        result: { kind, explanation: message, requested: notes, alternatives: choices },
      };
    }
    default:
      return { ok: false, problems: ['kind must be clarify, plan or unsupported', ...problems] };
  }
}
