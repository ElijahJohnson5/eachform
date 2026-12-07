/**
 * What a tenant administrator reads when Studio can't use a change (experience plan §5.7, plain
 * language everywhere a tenant looks). The checker's diagnostics stay as they are: precise, with
 * ids, for the CLI, logs and the model's own repairs. This layer only chooses what the
 * administrator reads, from the diagnostics' stable codes: what happened, that their draft is
 * kept, and one thing they can do next, in the host's name. No ids, no backticks, no nested
 * asides and no line said twice.
 */

/** The host's words: its product name, e.g. `FieldOps`. */
export interface TenantWords {
  readonly provider: string;
}

/** Used when the host doesn't name itself. */
export const DEFAULT_TENANT_WORDS: TenantWords = { provider: 'your provider' };

/** A checker or engine diagnostic as stored (severity absent on older turns: an error). */
export interface TenantProblem {
  readonly code: string;
  readonly severity?: string;
  readonly pointer?: string;
}

/** Why a turn produced no draft (`TurnOutcome['reason']`). */
export type RefusalReason = 'output' | 'plan' | 'unavailable' | 'limit';

export interface TenantRefusal {
  /** One paragraph: what happened, that the draft is kept, what to do next. */
  readonly text: string;
  /** Other distinct problems, one plain sentence each (often none). */
  readonly details: readonly string[];
}

export const DRAFT_KEPT = 'Your draft is unchanged.';
const TRY_AGAIN = 'Try asking for it another way, or one part at a time.';
const MAX_DETAILS = 3;

interface Said {
  /** What went wrong, as a sentence. */
  readonly text: string;
  /** The one thing to do next, when it is more specific than {@link TRY_AGAIN}. */
  readonly next?: string;
}

type Phrase = (words: TenantWords) => Said;

/** `text` starting a sentence ("your provider" → "Your provider"). */
export const capitalized = (text: string): string =>
  `${text.charAt(0).toUpperCase()}${text.slice(1)}`;

const GUARD: Phrase = ({ provider }) => ({
  text: 'Studio can’t add rules that block an action in the app yet.',
  next: `Ask ${provider} to add this rule for you, or ask Studio for a page or a list that tracks it instead.`,
});

const NOT_OFFERED: Phrase = ({ provider }) => ({
  text: `The change needs something ${provider} doesn’t offer to Studio.`,
  next: `Ask Studio for something close to it, or ask ${provider} whether they can offer it.`,
});

const STORAGE: Readonly<Record<string, Phrase>> = {
  required_added: () => ({
    text: 'A field can’t become required once records have been saved without it.',
    next: 'Keep the field optional: a form can still ask for it.',
  }),
  required_removed: () => ({
    text: 'A required field has to stay required, so older versions can still read the records saved under it.',
  }),
  property_removed: () => ({
    text: 'A field that saved records use can’t be removed.',
    next: 'Hide the field on the pages instead.',
  }),
  property_changed: () => ({
    text: 'A field that saved records use can’t change what kind of value it holds.',
    next: 'Ask Studio to add a new field instead.',
  }),
  collection_removed: () => ({
    text: 'Records your team has saved can’t be removed with the change.',
    next: 'Remove the pages that show them instead.',
  }),
  index_on_existing_field: () => ({
    text: 'A list can’t filter by a field that records were saved without.',
    next: 'Filter by a field this draft adds, or keep the list as it is.',
  }),
};

const STORAGE_DEFAULT: Phrase = () => ({
  text: 'The change doesn’t fit the records your team has already saved.',
  next: 'Ask Studio to add new optional fields instead of changing saved ones.',
});

/** Code prefixes in priority order (the first match names the problem). */
const BY_PREFIX: readonly (readonly [string, Phrase])[] = [
  ['authoring.guards_unavailable', GUARD],
  ['plan.guard', GUARD],
  [
    'plan.pin.',
    ({ provider }) => ({
      text: `${capitalized(provider)} updated the app since this conversation started.`,
      next: 'Start a new conversation to keep going.',
    }),
  ],
  ['authoring.feature_changed', () => ({ text: 'The change tried to edit a different feature.' })],
  [
    'plan.permission.',
    ({ provider }) => ({
      text: `The change needs a permission ${provider} doesn’t offer to Studio.`,
      next: `Ask Studio for something close to it, or ask ${provider} whether they can offer it.`,
    }),
  ],
  ['plan.capability.', NOT_OFFERED],
  ['plan.access.', NOT_OFFERED],
  ['plan.reference.', NOT_OFFERED],
  ['plan.navigation.unsupported', NOT_OFFERED],
  ['plan.view.unsupported', NOT_OFFERED],
  ['plan.field.kind_unsupported', NOT_OFFERED],
  ['plan.compute.unsupported', NOT_OFFERED],
  ['plan.condition.unsupported', NOT_OFFERED],
  [
    'plan.audience.unknown_role',
    ({ provider }) => ({
      text: `The change shows a page to a role ${provider} doesn’t have.`,
      next: 'Say who the page is for using one of the app’s roles.',
    }),
  ],
  [
    'plan.audience.',
    ({ provider }) => ({
      text: `The change shows a page to people ${provider} doesn’t let open that kind of page.`,
      next: 'Keep the page for the roles it is meant for.',
    }),
  ],
  [
    'plan.anchor.',
    () => ({ text: 'The change attaches records to something this kind of page doesn’t have.' }),
  ],
  [
    'plan.context.',
    () => ({ text: 'A page asks for a record this kind of page doesn’t open with.' }),
  ],
  // A layout of a page (ADR-0031): what the region editor or a request asked for.
  [
    'plan.region.unavailable',
    ({ provider }) => ({
      text: `${capitalized(provider)} doesn’t let Studio rearrange that part of the page.`,
      next: `Ask ${provider} whether they can offer it.`,
    }),
  ],
  [
    'plan.region.mode',
    ({ provider }) => ({
      text: `${capitalized(provider)} doesn’t let Studio rearrange that part of the page.`,
      next: `Ask ${provider} whether they can offer it.`,
    }),
  ],
  [
    'plan.region.block_unknown',
    () => ({
      text: 'The layout has a card this page doesn’t have.',
      next: 'Arrange the page’s own cards, or choose Usual layout and start again.',
    }),
  ],
  ['plan.region.block_twice', () => ({ text: 'The layout shows the same card twice.' })],
  ['plan.region.view_twice', () => ({ text: 'The layout shows the same list twice.' })],
  [
    'plan.region.view_unknown',
    () => ({
      text: 'The layout has a list this customization doesn’t have.',
      next: 'Add one of the lists under Your lists instead.',
    }),
  ],
  [
    'plan.region.view_kind',
    () => ({
      text: 'Only lists and totals can sit among the page’s cards, not forms, links or boards.',
    }),
  ],
  [
    'plan.region.empty',
    () => ({
      text: 'The layout has to keep at least one card on the page.',
      next: 'Show a card again, or choose Usual layout.',
    }),
  ],
  ['plan.region.', () => ({ text: 'Studio couldn’t arrange the page that way.' })],
  ['plan.board.', () => ({ text: 'Studio couldn’t set up the board that way.' })],
  ['plan.summary.', () => ({ text: 'Studio couldn’t set up those totals that way.' })],
  ['plan.compute.', () => ({ text: 'Studio couldn’t set up that calculated value.' })],
  [
    'plan.condition.',
    () => ({ text: 'Studio couldn’t set up when that field shows or is required.' }),
  ],
  ['plan.query.', () => ({ text: 'A list can’t sort or filter that way.' })],
  ['plan.sort.', () => ({ text: 'A list can’t sort or filter that way.' })],
  ['plan.link.', () => ({ text: 'A link points to a page that isn’t there.' })],
  [
    'plan.after_save.',
    () => ({
      text: 'Studio couldn’t set up where the form goes after saving.',
      next: 'Return to the page the form was opened from, or stay on the form.',
    }),
  ],
  ['ops.link.', () => ({ text: 'A link points to a page that isn’t there.' })],
  ['plan.page.slug_conflict', () => ({ text: 'Two pages would have the same address.' })],
  [
    'ops.batch.too_long',
    () => ({
      text: 'The change was too large to make at once.',
      next: 'Ask for one part at a time.',
    }),
  ],
  ['ops.missing.', () => ({ text: 'The change didn’t match the draft as it is now.' })],
  ['ops.exists.', () => ({ text: 'The change didn’t match the draft as it is now.' })],
];

const GENERIC: Phrase = () => ({ text: 'Part of the change didn’t pass Studio’s checks.' });

function said(code: string, words: TenantWords): Said {
  if (code.startsWith('ops.storage.')) {
    return (STORAGE[code.slice('ops.storage.'.length)] ?? STORAGE_DEFAULT)(words);
  }
  const found = BY_PREFIX.find(([prefix]) => code.startsWith(prefix));
  return (found?.[1] ?? GENERIC)(words);
}

/** One problem as a plain sentence for an administrator. */
export function problemText(code: string, words: TenantWords = DEFAULT_TENANT_WORDS): string {
  return said(code, words).text;
}

/** The one thing to do next about a problem, when there is a specific one. */
export function problemNext(
  code: string,
  words: TenantWords = DEFAULT_TENANT_WORDS,
): string | undefined {
  return said(code, words).next;
}

const isError = (problem: TenantProblem): boolean => problem.severity !== 'warning';

/** Why a turn left the draft as it was, in the administrator's words. */
export function tenantRefusal(
  reason: string,
  problems: readonly TenantProblem[],
  words: TenantWords = DEFAULT_TENANT_WORDS,
): TenantRefusal {
  const errors = problems.filter(isError);
  if (reason === 'unavailable') {
    return {
      text: `Studio didn’t get an answer this time. ${DRAFT_KEPT} Try again in a moment.`,
      details: [],
    };
  }
  if (reason === 'output' || (errors.length === 0 && reason !== 'limit')) {
    return {
      text: `Studio couldn’t turn that request into a change. ${DRAFT_KEPT} ${TRY_AGAIN}`,
      details: [],
    };
  }
  if (errors.length === 0) {
    return {
      text: `That request needed more steps than Studio takes for one change. ${DRAFT_KEPT} Ask for a smaller change, or one part at a time.`,
      details: [],
    };
  }
  const all = errors.map((problem) => said(problem.code, words));
  const [first] = all;
  const head = first ?? GENERIC(words);
  const details = [...new Set(all.map((item) => item.text))]
    .filter((text) => text !== head.text)
    .slice(0, MAX_DETAILS);
  return { text: `${head.text} ${DRAFT_KEPT} ${head.next ?? TRY_AGAIN}`, details };
}

/** A page's title from a diagnostic pointer (`/pages/<id>/…`), if the plan has it. */
export type PageTitleOf = (pointer: string) => string | null;

/**
 * A checker warning on a valid draft as a note for the administrator, or `null` when it is
 * only for developers (an unused permission or collection is tidied up by the provider's tools,
 * not by the person drafting).
 */
export function tenantNote(
  problem: TenantProblem,
  pageTitle: PageTitleOf,
  words: TenantWords = DEFAULT_TENANT_WORDS,
): string | null {
  const title = pageTitle(problem.pointer ?? '');
  const page = title ? `“${title}”` : 'One page';
  switch (problem.code) {
    case 'plan.binding.optional_context':
      return `${page} shows one record at a time, so people open it from that record.`;
    case 'plan.audience.excluded':
      return `${capitalized(words.provider)} doesn’t let some of the people ${title ? `“${title}”` : 'a page'} is meant for open this kind of page, so they won’t see it.`;
    default:
      return null;
  }
}

/** The administrator's notes for a draft's warnings, each said once. */
export function tenantNotes(
  problems: readonly TenantProblem[],
  pageTitle: PageTitleOf,
  words: TenantWords = DEFAULT_TENANT_WORDS,
): string[] {
  const notes = problems.flatMap((problem) => {
    const note = tenantNote(problem, pageTitle, words);
    return note === null ? [] : [note];
  });
  return [...new Set(notes)];
}

/** Unescapes one JSON Pointer segment. */
function unescapeSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

/** A {@link PageTitleOf} over a plan's pages. */
export function pageTitles(
  pages: Readonly<Record<string, { readonly title?: string } | undefined>>,
): PageTitleOf {
  return (pointer) => {
    const match = /^\/pages\/([^/]+)/.exec(pointer);
    if (!match?.[1]) return null;
    const page = pages[unescapeSegment(match[1])];
    return typeof page?.title === 'string' && page.title !== '' ? page.title : null;
  };
}
