/**
 * The members of every operation, in one table: the parser (`parse.ts`) validates input with it
 * and the JSON Schema (`schema.ts`) is generated from it, so the two cannot drift.
 *
 * Every member that is part of a plan (an id, a label, a view, a collection, a step …) is checked
 * against the protocol's own `feature-plan` JSON Schema at run time: the value is placed where it
 * belongs in a minimal plan and that plan is validated (`validateSchema`, then `explainSchema` for
 * readable problems). Nothing is re-implemented here, so an operation accepts exactly what a plan
 * accepts in that place.
 */

import { ProtocolError, explainSchema, validateSchema } from '@eachform/protocol';
import type { SchemaProblem } from '@eachform/protocol';

import type { PlanOpKind } from './types.ts';

export type MemberKind =
  | 'pageId'
  | 'viewId'
  | 'collectionName'
  | 'fieldName'
  | 'stepId'
  | 'inputName'
  | 'label'
  | 'pageTitle'
  | 'description'
  | 'semver'
  | 'choiceValue'
  | 'roles'
  | 'boolean'
  | 'indexes'
  | 'permissions'
  | 'limit'
  | 'sort'
  | 'collection'
  | 'fieldSchema'
  | 'page'
  | 'view'
  | 'viewFields'
  | 'where'
  | 'afterSave'
  | 'link'
  | 'step'
  | 'stepBinding'
  | 'navigation'
  | 'plan'
  | 'viewRef'
  | 'viewRefs'
  | 'summaryTiles'
  | 'summaryGroups'
  | 'boardOptions'
  | 'boardMoves'
  | 'columnLimit'
  | 'conditionRule'
  | 'condition'
  | 'computation'
  | 'regionName'
  | 'region'
  | 'menuName'
  | 'menuProfile';

export interface MemberSpec {
  readonly kind: MemberKind;
  readonly optional?: true;
  /** `null` is a value (it removes). */
  readonly nullable?: true;
}

const m = (kind: MemberKind, more: Omit<MemberSpec, 'kind'> = {}): MemberSpec => ({
  kind,
  ...more,
});
const OPTIONAL = { optional: true } as const;
const NULLABLE = { nullable: true } as const;

const page = m('pageId');
const view = m('viewId');
const collection = m('collectionName');
const field = m('fieldName');

/** The members of each operation besides `op`. */
export const OP_MEMBERS: Readonly<Record<PlanOpKind, Readonly<Record<string, MemberSpec>>>> = {
  setFeatureInfo: {
    description: m('description', { optional: true, nullable: true }),
    version: m('semver', OPTIONAL),
  },
  setPermissions: { permissions: m('permissions') },
  addCollection: { collection, definition: m('collection') },
  removeCollection: { collection },
  addField: {
    collection,
    field,
    label: m('label'),
    schema: m('fieldSchema'),
    required: m('boolean', OPTIONAL),
    showIn: m('viewRefs', OPTIONAL),
    before: m('fieldName', OPTIONAL),
  },
  removeField: { collection, field },
  setFieldLabel: { collection, field, label: m('label'), in: m('viewRef', OPTIONAL) },
  setFieldRequired: { collection, field, required: m('boolean') },
  addEnumValue: {
    collection,
    field,
    value: m('choiceValue'),
    label: m('label', OPTIONAL),
    before: m('choiceValue', OPTIONAL),
  },
  removeEnumValue: { collection, field, value: m('choiceValue') },
  setIndexes: { collection, indexes: m('indexes') },
  addPage: { page, definition: m('page') },
  removePage: { page },
  setPageTitle: { page, title: m('pageTitle') },
  setAudience: { page, roles: m('roles', NULLABLE) },
  setNavigation: { page, navigation: m('navigation', NULLABLE) },
  addView: { page, view: m('view'), before: m('viewId', OPTIONAL) },
  removeView: { page, view },
  setViewFields: { page, view, fields: m('viewFields') },
  setViewFilter: {
    page,
    view,
    where: m('where', NULLABLE),
    limit: m('limit', { optional: true, nullable: true }),
    sort: m('sort', { optional: true, nullable: true }),
  },
  setAfterSave: { page, view, afterSave: m('afterSave', NULLABLE) },
  addLink: { page, view, link: m('link'), before: m('pageId', OPTIONAL) },
  removeLink: { page, view, to: m('pageId') },
  addActionStep: { page, view, step: m('step'), before: m('stepId', OPTIONAL) },
  bindStepInput: {
    page,
    view,
    step: m('stepId'),
    input: m('inputName'),
    binding: m('stepBinding', NULLABLE),
  },
  removeActionStep: { page, view, step: m('stepId') },
  setSummaryTiles: { page, view, tiles: m('summaryTiles') },
  setSummaryGroups: { page, view, groups: m('summaryGroups') },
  setBoard: {
    page,
    view,
    groupBy: m('fieldName', OPTIONAL),
    options: m('boardOptions', { optional: true, nullable: true }),
    moves: m('boardMoves', { optional: true, nullable: true }),
    columnLimit: m('columnLimit', { optional: true, nullable: true }),
  },
  setFieldCondition: {
    page,
    view,
    field: m('fieldName', OPTIONAL),
    label: m('label', OPTIONAL),
    rule: m('conditionRule'),
    condition: m('condition', NULLABLE),
  },
  addComputedField: {
    page,
    view,
    label: m('label'),
    compute: m('computation'),
    before: m('label', OPTIONAL),
  },
  removeComputedField: { page, view, label: m('label') },
  replaceRegion: { region: m('regionName'), definition: m('region', NULLABLE) },
  arrangeMenu: { menu: m('menuName'), profile: m('menuProfile', NULLABLE) },
  replacePlan: { plan: m('plan') },
};

/** What a short sentence says each operation does (for the schema's descriptions and tool docs). */
export const OP_SUMMARIES: Readonly<Record<PlanOpKind, string>> = {
  setFeatureInfo: 'Change the feature description (null removes it) or version.',
  setPermissions: 'Set the permissions the feature requests (must cover what its pages use).',
  addCollection: 'Add a feature-owned collection (a record type).',
  removeCollection: 'Remove a collection the published revision does not have.',
  addField:
    'Add a record field with its label, before field `before` or last; showIn appends it to those views. On a published collection it must be optional.',
  removeField: 'Remove a field the published revision does not have (and its view entries).',
  setFieldLabel: 'Rename a field everywhere it is shown, or only in one view (`in`).',
  setFieldRequired: 'Make a field required or optional (only a field added in this draft).',
  addEnumValue:
    'Add a choice to a choice field, before `before` or last (also to a published field: additive).',
  removeEnumValue:
    'Remove a choice added in this draft (a published choice stays: records may hold it).',
  setIndexes:
    'Set the indexed fields (what lists may filter on). Published indexes stay; new ones only on new fields.',
  addPage: 'Add a page.',
  removePage: 'Remove a page and every link to it.',
  setPageTitle: 'Rename a page.',
  setAudience: 'Set the declared roles a page is for (null: whoever the app allows).',
  setNavigation: 'Set the page’s navigation entry (null takes it out of the navigation).',
  addView: 'Add a view (with an id) to a page, before view `before` or last.',
  removeView: 'Remove a view (a page keeps at least one).',
  setViewFields: 'Set a view’s fields, complete and in order: what it shows, labels, badges.',
  setViewFilter:
    'Set which records a collection list shows (`where`, null: all), its `limit`, and their order (`sort`: { field, direction }; null: by creation time).',
  setAfterSave:
    'Set where an edit or create form goes after saving (null: back to the page it was opened from, saying what it saved; false: stay on the form; { page?, message? }: return to `page` and say `message` there, `{field}` standing for what the form sent).',
  addLink: 'Add a link to another page (one per target page in a view).',
  removeLink: 'Remove the view’s link to page `to`.',
  addActionStep: 'Add a step to an action form, before step `before` or last.',
  bindStepInput: 'Bind one input of an action step (null unbinds it).',
  removeActionStep: 'Remove a step (an action keeps at least one).',
  setSummaryTiles:
    'Set a summary’s tiles, complete and in order: each counts records or adds up a numeric field (optionally of records matching `where`), with its label, format and link.',
  setSummaryGroups:
    'Set a summary’s breakdowns, complete and in order: each counts records or adds up a field per value of indexed field `by`.',
  setBoard:
    'Change a board: the choice field its columns are (`groupBy`), how columns read (`options`; null: as forms label them), the moves a card may make (`moves`: each from one of `from` to `to`; null or []: read only) and cards per column before “show more” (`columnLimit`; null: 6).',
  setFieldCondition:
    'Show a view entry (visibleWhen) or require a form field (requiredWhen) only when a condition on other fields of the record holds; null removes it. Name the entry by record `field`, or by `label` for a computed value. In a form, visibleWhen reads only fields above the entry.',
  addComputedField:
    'Show a value computed from the record’s fields (add, subtract, multiply, daysBetween; money × number rounds to whole cents), labelled `label`, before the entry for field or label `before`, or last.',
  removeComputedField: 'Remove the computed value labelled `label` from a view.',
  replaceRegion:
    'Rearrange a replaceable region of an app screen (the catalog’s plannable slots): `definition` is its whole layout, { layout: [{ cells: [{ block } | { view }] }], views? }, rows in order, 1-3 cells side by side per row; a block no cell places is hidden. null gives the region its usual layout back.',
  arrangeMenu:
    'Arrange a menu of the app (the catalog’s slots with `menu`): `profile` is its whole arrangement, { items: [{ entry } | { page } (each with an optional new `label`) | { group, items: [links] }], hidden?: [{ entry } | { page }] }. List every link in the order wanted (links left out follow in their usual order); a group shows as a menu of its links; hidden links leave the menu but their pages still open for everyone the app allows. Reserved entries keep their place, name and visibility: never name them. null gives the menu its usual order back.',
  replacePlan: 'Replace the whole plan (fallback only).',
};

// ---- Validation against the protocol's feature-plan schema ----

const PIN = `sha256:${'0'.repeat(64)}`;
type Doc = Record<string, unknown>;

const planDoc = (more: Doc = {}): Doc => ({
  planVersion: 1,
  feature: { id: 'wrapper', version: '1.0.0' },
  pins: { catalog: PIN, contract: PIN },
  permissions: [],
  pages: {},
  ...more,
});
const listView = (more: Doc = {}): Doc => ({
  id: 'wrapper',
  kind: 'list',
  collection: 'wrapper',
  fields: [{ label: 'Wrapper', value: { field: 'wrapper' } }],
  ...more,
});
const pageDoc = (more: Doc = {}): Doc => ({
  surface: 'wrapper.page',
  slug: 'wrapper',
  title: 'Wrapper',
  views: [listView()],
  ...more,
});
const collectionDoc = (more: Doc = {}): Doc => ({
  access: 'wrapper',
  anchor: { field: 'wrapper', entity: 'wrapper' },
  record: { type: 'object', additionalProperties: false, properties: {} },
  indexes: [],
  maxRecordBytes: 2,
  maxRecordsPerTenant: 1,
  ...more,
});
const inPage = (more: Doc): Doc => planDoc({ pages: { wrapper: pageDoc(more) } });
const inView = (more: Doc): Doc => inPage({ views: [listView(more)] });
const step = (more: Doc = {}): Doc => ({
  id: 'wrapper',
  action: 'wrapper.action',
  input: {},
  ...more,
});

/** A minimal plan holding `value` where a member of `kind` belongs, and the value's pointer. */
function placed(kind: MemberKind, value: unknown): { doc: Doc; at: string } | undefined {
  const V = '/pages/wrapper/views/0';
  switch (kind) {
    case 'pageId':
      return typeof value === 'string'
        ? { doc: planDoc({ pages: { [value]: pageDoc() } }), at: `/pages/${escape(value)}` }
        : undefined;
    case 'viewId':
      return { doc: inView({ id: value }), at: `${V}/id` };
    case 'collectionName':
      return typeof value === 'string'
        ? {
            doc: planDoc({ collections: { [value]: collectionDoc() } }),
            at: `/collections/${escape(value)}`,
          }
        : undefined;
    case 'fieldName':
      return {
        doc: inView({ kind: 'edit', fields: [{ field: value, label: 'Wrapper' }] }),
        at: `${V}/fields/0/field`,
      };
    case 'stepId':
      return {
        doc: inView({ kind: 'action', steps: [step({ id: value })] }),
        at: `${V}/steps/0/id`,
      };
    case 'inputName':
      return typeof value === 'string'
        ? {
            doc: inView({ kind: 'action', steps: [step({ input: { [value]: { const: 1 } } })] }),
            at: `${V}/steps/0/input/${escape(value)}`,
          }
        : undefined;
    case 'label':
      return { doc: inView({ title: value }), at: `${V}/title` };
    case 'pageTitle':
      return { doc: inPage({ title: value }), at: '/pages/wrapper/title' };
    case 'description':
      return {
        doc: planDoc({ feature: { id: 'wrapper', version: '1.0.0', description: value } }),
        at: '/feature/description',
      };
    case 'semver':
      return {
        doc: planDoc({ feature: { id: 'wrapper', version: value } }),
        at: '/feature/version',
      };
    case 'choiceValue':
      return {
        doc: inView({
          kind: 'action',
          steps: [{ id: 'wrapper', transition: { field: 'wrapper', from: ['x'], to: value } }],
        }),
        at: `${V}/steps/0/transition/to`,
      };
    case 'roles':
      return { doc: inPage({ audience: { roles: value } }), at: '/pages/wrapper/audience/roles' };
    case 'indexes':
      return {
        doc: planDoc({ collections: { wrapper: collectionDoc({ indexes: value }) } }),
        at: '/collections/wrapper/indexes',
      };
    case 'permissions':
      return { doc: planDoc({ permissions: value }), at: '/permissions' };
    case 'limit':
      return { doc: inView({ limit: value }), at: `${V}/limit` };
    case 'sort':
      return { doc: inView({ sort: value }), at: `${V}/sort` };
    case 'collection':
      return { doc: planDoc({ collections: { wrapper: value } }), at: '/collections/wrapper' };
    case 'fieldSchema':
      return {
        doc: planDoc({
          collections: {
            wrapper: collectionDoc({
              record: {
                type: 'object',
                additionalProperties: false,
                properties: { wrapper: value },
              },
            }),
          },
        }),
        at: '/collections/wrapper/record/properties/wrapper',
      };
    case 'page':
      return { doc: planDoc({ pages: { wrapper: value } }), at: '/pages/wrapper' };
    case 'view':
      return { doc: inPage({ views: [value] }), at: V };
    case 'viewFields':
      return { doc: inView({ fields: value }), at: `${V}/fields` };
    case 'where':
      return { doc: inView({ where: value }), at: `${V}/where` };
    case 'afterSave':
      return { doc: inView({ kind: 'create', afterSave: value }), at: `${V}/afterSave` };
    case 'link':
      return { doc: inView({ links: [value] }), at: `${V}/links/0` };
    case 'step':
      return { doc: inView({ kind: 'action', steps: [value] }), at: `${V}/steps/0` };
    case 'stepBinding':
      return {
        doc: inView({ kind: 'action', steps: [step({ input: { wrapper: value } })] }),
        at: `${V}/steps/0/input/wrapper`,
      };
    case 'navigation':
      return { doc: inPage({ navigation: value }), at: '/pages/wrapper/navigation' };
    case 'plan':
      return { doc: isDoc(value) ? value : { value }, at: '' };
    case 'regionName':
      return typeof value === 'string'
        ? {
            doc: planDoc({ regions: { [value]: { layout: [{ cells: [{ block: 'wrapper' }] }] } } }),
            at: `/regions/${escape(value)}`,
          }
        : undefined;
    case 'region':
      return {
        doc: planDoc({ regions: { 'wrapper.region': value } }),
        at: '/regions/wrapper.region',
      };
    case 'menuName':
      return typeof value === 'string'
        ? {
            doc: planDoc({ navigation: { [value]: { items: [] } } }),
            at: `/navigation/${escape(value)}`,
          }
        : undefined;
    case 'menuProfile':
      return {
        doc: planDoc({ navigation: { 'wrapper.menu': value } }),
        at: '/navigation/wrapper.menu',
      };
    case 'summaryTiles':
    case 'summaryGroups': {
      const member = kind === 'summaryTiles' ? 'tiles' : 'groups';
      return {
        doc: inPage({
          views: [{ id: 'wrapper', kind: 'summary', collection: 'wrapper', [member]: value }],
        }),
        at: `${V}/${member}`,
      };
    }
    case 'boardOptions':
    case 'boardMoves':
    case 'columnLimit': {
      const member =
        kind === 'boardOptions' ? 'options' : kind === 'boardMoves' ? 'moves' : 'columnLimit';
      // An empty list of moves is a read-only board: placed as none.
      const placedValue = kind === 'boardMoves' && Array.isArray(value) && value.length === 0;
      return {
        doc: inPage({
          views: [
            {
              id: 'wrapper',
              kind: 'board',
              collection: 'wrapper',
              groupBy: 'wrapper',
              fields: [{ label: 'Wrapper', value: { field: 'wrapper' } }],
              ...(placedValue ? {} : { [member]: value }),
            },
          ],
        }),
        at: `${V}/${member}`,
      };
    }
    case 'condition':
      return {
        doc: inView({
          kind: 'edit',
          fields: [{ field: 'wrapper', label: 'W', visibleWhen: value }],
        }),
        at: `${V}/fields/0/visibleWhen`,
      };
    case 'computation':
      return {
        doc: inView({ fields: [{ label: 'Wrapper', value: { compute: value } }] }),
        at: `${V}/fields/0/value/compute`,
      };
    case 'boolean':
    case 'conditionRule':
    case 'viewRef':
    case 'viewRefs':
      return undefined;
    default:
      return undefined;
  }
}

const escape = (segment: string): string => segment.replaceAll('~', '~0').replaceAll('/', '~1');

const isDoc = (value: unknown): value is Doc =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** One problem with a member value: where inside the value, and what. */
export interface MemberProblem {
  /** JSON Pointer inside the member value (`''`: the value itself). */
  pointer: string;
  readonly message: string;
  readonly alternative: string;
}

function alternativeOf(problem: SchemaProblem): string {
  const expected = problem.expected ?? [];
  switch (problem.keyword) {
    case 'additionalProperties':
      return `Remove \`${problem.property ?? ''}\`${expected.length > 0 ? `; it takes ${expected.join(', ')}` : ''}.`;
    case 'required':
      return problem.property === undefined
        ? `Give it exactly one of ${expected.join(', ')}.`
        : `Add \`${problem.property}\`.`;
    case 'enum':
    case 'const':
      return `Use one of: ${expected.join(', ')}.`;
    case 'type':
      return `Write a ${expected.join(' or ')} value here.`;
    default:
      return 'Follow the FeaturePlan schema for this member (see the operation schema).';
  }
}

/** Problems with `value` as a member of `kind` (empty when it is valid). */
export function memberProblems(kind: MemberKind, value: unknown): MemberProblem[] {
  if (kind === 'boolean') {
    return typeof value === 'boolean'
      ? []
      : [{ pointer: '', message: 'must be true or false', alternative: 'Write true or false.' }];
  }
  if (kind === 'conditionRule') {
    return value === 'visibleWhen' || value === 'requiredWhen'
      ? []
      : [
          {
            pointer: '',
            message: 'must be "visibleWhen" or "requiredWhen"',
            alternative:
              'Use visibleWhen (when it shows) or requiredWhen (when it must be filled in).',
          },
        ];
  }
  if (kind === 'viewRef') return viewRefProblems(value, '');
  if (kind === 'viewRefs') {
    if (!Array.isArray(value) || value.length === 0 || value.length > 8) {
      return [
        {
          pointer: '',
          message: 'must be a list of 1 to 8 { page, view }',
          alternative: 'Name the views as [{ "page": …, "view": … }].',
        },
      ];
    }
    return value.flatMap((item, index) => viewRefProblems(item, `/${index}`));
  }
  const slot = placed(kind, value);
  if (slot === undefined) {
    return [{ pointer: '', message: 'must be a string', alternative: 'Write a string here.' }];
  }
  try {
    validateSchema('feature-plan', slot.doc);
    return [];
  } catch (error) {
    if (!(error instanceof ProtocolError)) throw error;
  }
  const inside = explainSchema('feature-plan', slot.doc).filter(
    (problem) => problem.pointer === slot.at || problem.pointer.startsWith(`${slot.at}/`),
  );
  if (inside.length === 0) {
    return [
      {
        pointer: '',
        message: 'is not valid here',
        alternative: 'Follow the FeaturePlan schema for this member.',
      },
    ];
  }
  return inside.map((problem) => ({
    pointer: problem.pointer.slice(slot.at.length),
    message: problem.message,
    alternative: alternativeOf(problem),
  }));
}

function viewRefProblems(value: unknown, at: string): MemberProblem[] {
  if (!isDoc(value) || Object.keys(value).toSorted().join(',') !== 'page,view') {
    return [
      {
        pointer: at,
        message: 'must be exactly { page, view }',
        alternative: 'Write { "page": <page id>, "view": <view id> }.',
      },
    ];
  }
  const under = (member: string, problems: MemberProblem[]): MemberProblem[] =>
    problems.map((p) => Object.assign(p, { pointer: `${at}/${member}${p.pointer}` }));
  return [
    ...under('page', memberProblems('pageId', value['page'])),
    ...under('view', memberProblems('viewId', value['view'])),
  ];
}
