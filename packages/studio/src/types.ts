// What the host's Studio relay answers, narrowed for rendering. The relay checked every answer
// against the request and the host's own tenant before forwarding it (`@eachform/server/studio`);
// the readers in `read.ts` only check the members Studio reads.

import type { JsonObject, JsonValue, MenuProfile } from '@eachform/react';
import type { PreviewPageSpec, PreviewRecord, PreviewSample } from '@eachform/react/preview';

import type { Review, ReviewChange } from './review-text.ts';

/** The relay's `capabilities` answer: who Studio acts for and what the host allows. */
export interface Bootstrap {
  readonly tenantId: string;
  readonly actorId: string;
  /** Technical details only. */
  readonly appId: string;
  readonly environmentId: string;
  readonly contractDigest: string | null;
  /** The relay binding for this tenant and actor (absent from an older relay). */
  readonly instance?: string;
  /**
   * Whether this person may draft changes (the relay re-checks it). Without it Studio shows what
   * is live and its history, and offers no way to start or change a draft.
   */
  readonly canDraft: boolean;
  /** Whether this person may publish and restore (the relay re-checks it). */
  readonly canPublish: boolean;
  /**
   * Conversational drafts: off (`null`), or on for these features (`null`: any installed), and
   * whether Studio can also start a new feature of the organization's own (ADR-0033).
   */
  readonly authoring: {
    readonly features: readonly string[] | null;
    readonly blank: boolean;
    /**
     * Host slots a draft can put a panel in ("Add something here"); empty from an older relay,
     * which Studio then never asks to place one.
     */
    readonly places: readonly string[];
  } | null;
  /**
   * How drafts are previewed (E4): `live-read-only` (the organization's real data, read only,
   * through the relay) or `synthetic` (sample data). An older relay says nothing: synthetic.
   */
  readonly preview: PreviewMode;
}

export type PreviewMode = 'live-read-only' | 'synthetic';

/** Where a draft or a revision came from. */
export interface Origin {
  readonly kind: string;
  readonly draftVersion: number;
}

/** Why the publish policy did not simply permit a change (ADR-0027), in plain language. */
export interface DecisionReason {
  readonly message: string;
  /** A supported change the organization could make instead. */
  readonly alternative?: string | null;
  readonly code?: string;
  readonly outcome?: string;
  readonly rule?: string | null;
}

/**
 * The publish policy's decision on a request, or its prediction for a preview (ADR-0027).
 * Optional: a control plane without the policy sends none, and Studio falls back to the
 * request's state and reason.
 */
export interface PublicationDecision {
  /** `permit`, `review` or `deny` (other values: a newer policy; shown by state). */
  readonly outcome: string;
  /** `policy` (the provider's rules) or `provider` (a person at the provider). */
  readonly decidedBy?: string;
  readonly reasons?: readonly DecisionReason[];
  /** Supported changes the organization could make instead. */
  readonly alternatives?: readonly string[];
  readonly rules?: readonly string[];
  readonly decidedAt?: string | null;
}

/** A publication request and where it stands (ADR-0020's state machine). */
export interface Publication {
  readonly id: string;
  readonly kind: 'publish' | 'rollback';
  readonly state: string;
  readonly version: string;
  readonly artifactDigest: string;
  readonly bindingDigest?: string;
  readonly requestedAt?: string;
  readonly decidedAt?: string | null;
  readonly reason: string | null;
  readonly nextStep: string | null;
  readonly observedGeneration?: number | null;
  readonly decision?: PublicationDecision | null;
}

export interface FeatureOffer {
  readonly id: string;
  readonly version: string;
  readonly artifactDigest: string;
  readonly offeredAt?: string;
  /** A build of this organization's own Studio draft (ADR-0024), or `null`. */
  readonly origin?: Origin | null;
  /** On the newest provider offer of a feature the organization doesn't use: what it adds. */
  readonly template?: FeatureTemplate | null;
}

export interface FeatureRevision {
  readonly version: string;
  readonly artifactDigest: string;
  /** When this organization started running it. */
  readonly since?: string;
  readonly current: boolean;
  /** A revision published from this organization's Studio draft (ADR-0025), or `null`. */
  readonly origin?: Origin | null;
}

/** What a template the organization doesn't use yet is, and what it adds (ADR-0033). */
export interface FeatureTemplate {
  readonly description: string | null;
  /** Page titles. */
  readonly pages: readonly string[];
  /** Places in the app it adds to (slot ids), or `null`. */
  readonly slots: readonly string[] | null;
  /** The record collections it keeps. */
  readonly collections: readonly string[];
}

/**
 * Where a feature came from for this organization: `tenant` (made by its own team in Studio),
 * `template` (a provider feature it started using from Studio) or `provider`.
 */
export type FeatureOrigin = 'tenant' | 'template' | 'provider';

/** One feature the provider offers, or the organization made, with its state (`GET features`). */
export interface FeatureState {
  readonly feature: string;
  /** The name the organization gave its own feature (absent: a provider feature). */
  readonly name?: string | null;
  readonly owner?: 'tenant' | 'provider';
  readonly origin?: FeatureOrigin;
  readonly active: {
    readonly version: string;
    readonly artifactDigest: string;
    /** `enabled`, or `disabled` when it is turned off (by the organization or the provider). */
    readonly state: string;
    /** Who turned it off and when (ADR-0043), `null` while on; absent from an older control plane. */
    readonly turnedOff?: TurnedOff | null;
    /** Whether the app runs the current state yet (a turn-off or turn-on reached the runtime). */
    readonly settled?: boolean;
    /** Where it shows: regions, menus and panels by their names, and its pages. */
    readonly places?: readonly FeaturePlace[];
    readonly origin?: Origin | null;
    readonly observedGeneration?: number | null;
    readonly observedAt?: string | null;
    /** Host slots the running revision shows panels in (absent from an older control plane). */
    readonly slots?: readonly string[];
  } | null;
  readonly offers: readonly FeatureOffer[];
  /** Recent publication requests, newest first. */
  readonly requests: readonly Publication[];
  /** Revisions this organization ran, newest first. */
  readonly history: readonly FeatureRevision[];
  /** When it was turned off and on again, newest first (absent: an older control plane). */
  readonly switches?: readonly FeatureSwitch[];
}

/** Who turned a feature off (ADR-0043). `you`: the person looking did. */
export interface TurnedOff {
  readonly by: 'tenant' | 'provider';
  readonly at: string | null;
  readonly you?: boolean;
}

/** One place a feature shows in the app. `label` is `null` when the app names no such place. */
export type FeaturePlace =
  | { readonly kind: 'region' | 'menu' | 'panel'; readonly label: string | null }
  | { readonly kind: 'pages'; readonly titles: readonly string[] };

/** A feature turned off or on again, in History. */
export interface FeatureSwitch {
  readonly state: 'enabled' | 'disabled';
  readonly by: 'tenant' | 'provider';
  readonly at: string;
}

/** The synthetic data a preview renders (a provider's preview fixtures). */
export interface PreviewFixtureData {
  readonly description?: string;
  readonly pageContext: JsonObject;
  readonly resources: Readonly<Record<string, JsonValue>>;
  readonly records: Readonly<Record<string, readonly PreviewRecord[]>>;
  readonly samples: readonly PreviewSample[];
  /** Choice fields in declared order, per collection, for sorted lists (absent: older relays). */
  readonly choices?: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
}

/** The control plane's preview package of one offered revision. */
export interface PreviewPackage {
  readonly offer: {
    readonly id: string;
    readonly feature: string;
    readonly version: string;
    readonly artifactDigest: string;
    readonly manifestDigest: string;
    readonly reportDigest: string;
  };
  readonly pages: readonly PreviewPageSpec[];
  readonly fixtures: PreviewFixtureData;
  readonly review: Review;
  readonly active: { readonly version: string; readonly artifactDigest: string } | null;
  readonly changes: readonly ReviewChange[];
  readonly binding: { readonly digest: string; readonly document: unknown } | null;
  readonly problem: { readonly code: string; readonly message: string } | null;
  /** What the publish policy would decide if the organization published now (a prediction). */
  readonly decision?: PublicationDecision | null;
}

export interface ConversationBase {
  readonly version: string;
  readonly installedAt: string | null;
  readonly artifactDigest: string;
  readonly origin:
    | { readonly kind: 'provider' }
    | { readonly kind: 'studio_draft'; readonly draftVersion: number };
}

export interface AuthoringTurn {
  readonly seq: number;
  readonly from: 'admin' | 'studio';
  /** `message`, `edit` (a direct edit or undo), or Studio's `clarification`, `draft`, … */
  readonly kind: string;
  readonly text: string;
  readonly options: readonly { readonly value: string; readonly label: string }[];
  readonly details: readonly string[];
  /** What the turn changed in the draft, line by line (E3-b). */
  readonly changes?: readonly string[];
  readonly turnId?: string | null;
  /** A refusal's precise explanation and checks, shown only under Technical details. */
  readonly technical?: readonly string[];
}

/** A condition as the plan has it (ADR-0037), sent back whole, and how it reads. */
export interface OutlineRule {
  readonly condition: RuleCondition;
  /** "Shows only when Status is Rejected", "Required when Quantity is more than 0". */
  readonly text: string;
}

/** A plan condition (`PlanRecordCondition`): `{field, equals | …}` or `all`/`any` of them. */
export type RuleCondition = Readonly<Record<string, unknown>>;

/** A plan computation (`PlanComputation`): `{multiply | add | subtract | daysBetween: […]}`. */
export type RuleComputation = Readonly<Record<string, unknown>>;

/** How a condition may compare a field (ADR-0037). */
export type Comparator =
  | 'equals'
  | 'notEquals'
  | 'oneOf'
  | 'isSet'
  | 'greaterThan'
  | 'lessThan'
  | 'before'
  | 'after';

/** A field a condition or computed value of a view may read. */
export interface ConditionField {
  readonly field: string;
  readonly label: string;
  readonly type: 'choice' | 'text' | 'number' | 'money' | 'date' | 'dateTime' | 'boolean' | 'other';
  readonly comparators: readonly Comparator[];
  /** Whether a computed value may use it (numbers and amounts; dates in days between). */
  readonly computable: boolean;
  readonly currency?: string;
  readonly choices?: readonly { readonly value: string; readonly label: string }[];
}

/** One field a view shows, or could show again (edit mode, E3-b). */
export interface OutlineField {
  /** Stable within its view. */
  readonly key: string;
  readonly label: string;
  /**
   * `display` (a shown value), `control` (a form input), `input` (an action input) or `computed`
   * (a value worked out from the record's fields, ADR-0037).
   */
  readonly kind: 'display' | 'control' | 'input' | 'computed';
  /** The record field, for a collection view's entry. */
  readonly field: string | null;
  /** The entry as the plan has it (sent back whole when the view's fields change). */
  readonly entry: Readonly<Record<string, unknown>>;
  /** A choice field's choices, in declared order (absent: not a choice field). */
  readonly choices?: readonly { readonly value: string; readonly label: string }[];
  /** When it shows (ADR-0037). */
  readonly visibleWhen?: OutlineRule;
  /** When a form field must be filled in (ADR-0037). */
  readonly requiredWhen?: OutlineRule;
  /** A computed value: what it computes and how that reads ("Quantity × Unit price"). */
  readonly computed?: { readonly compute: RuleComputation; readonly text: string };
}

export interface OutlineView {
  readonly id: string;
  readonly kind: string;
  readonly title: string | null;
  readonly collection: string | null;
  readonly fields: readonly OutlineField[];
  readonly hidden: readonly OutlineField[];
  readonly canAddField: boolean;
  readonly requiredAllowed: boolean;
  /**
   * The fields a condition or computed value may read (ADR-0037): in a form its controls in
   * order (a "show only when" reads only those above), else the record's fields. Absent from an
   * older relay.
   */
  readonly conditionFields?: readonly ConditionField[];
  /** A list of records: its filter, its order and what it may be sorted by (ADR-0035). */
  readonly order?: {
    readonly where: Readonly<Record<string, unknown>> | null;
    readonly sort: { readonly field: string; readonly direction: 'asc' | 'desc' } | null;
    readonly fields: readonly {
      readonly field: string;
      readonly label: string;
      readonly asc: string;
      readonly desc: string;
    }[];
  } | null;
  /** A summary view's tiles and groups as the plan has them (sent back whole when they change). */
  readonly summary?: {
    readonly tiles: readonly OutlineSummaryItem[];
    readonly groups: readonly OutlineSummaryItem[];
  };
  /** A board's grouping, columns, labels, moves and column limit (ADR-0038). */
  readonly board?: OutlineBoard;
}

/** A board view as edit mode changes it (ADR-0038): `setBoard` sends members back whole. */
export interface OutlineBoard {
  readonly groupBy: string;
  readonly groupable: readonly { readonly field: string; readonly label: string }[];
  readonly columns: readonly { readonly value: string; readonly label: string }[];
  readonly options: Readonly<Record<string, string | undefined>> | null;
  readonly moves: readonly { readonly from: readonly string[]; readonly to: string }[];
  readonly columnLimit: number | null;
}

/** One tile or group of a summary view (ADR-0036): its id and label, and the rest as the plan has it. */
export type OutlineSummaryItem = Readonly<Record<string, unknown>> & {
  readonly id: string;
  readonly label: string;
};

export interface OutlinePage {
  readonly id: string;
  readonly title: string;
  readonly audience: readonly string[] | null;
  readonly navigation: string | null;
  readonly views: readonly OutlineView[];
}

/** The draft as edit mode changes it: pages, views, fields, and the roles a page may name. */
export interface DraftOutline {
  readonly pages: readonly OutlinePage[];
  readonly roles: readonly {
    readonly value: string;
    readonly label: string;
    /** What the role means (the host's description); optional for older relays. */
    readonly description?: string;
  }[];
  /** Field types and kinds the host supports (absent from an older relay: the plain types). */
  readonly fieldTypes?: readonly string[];
  /** Entities a reference field may name ("Person", "Job"). */
  readonly references?: readonly { readonly entity: string; readonly label: string }[];
  /** What the host works out in pages (ADR-0037); absent from an older relay: neither. */
  readonly expressions?: readonly ('conditions' | 'computed')[];
}

export interface AuthoringPreview {
  readonly feature: string;
  readonly pages: readonly (PreviewPageSpec & {
    readonly navigation: { readonly label: string } | null;
    /** The host slot a panel goes in ("Add something here"); absent or `null` for a page. */
    readonly slot?: string | null;
  })[];
  readonly fixtures: PreviewFixtureData | null;
  /** The regions the draft rearranges (ADR-0031): name, panel id and layout tree. */
  readonly regions?: readonly {
    readonly region: string;
    readonly id: string;
    readonly tree: unknown;
  }[];
}

/** A plan region cell as the plan has it (ADR-0031). */
export type RegionPlanCell = { readonly block: string } | { readonly view: string };

/**
 * A region the conversation may rearrange (ADR-0031): its label, its cards in their usual order,
 * the draft's layout of it (`null`: the usual one) and the feature content it may show.
 */
export interface RegionOutline {
  readonly name: string;
  readonly label: string;
  readonly blocks: readonly { readonly block: string; readonly label: string }[];
  readonly layout: {
    readonly layout: readonly { readonly cells: readonly RegionPlanCell[] }[];
    readonly views?: readonly JsonObject[];
  } | null;
  readonly panels: readonly {
    readonly id: string;
    readonly title: string;
    /** The plan view a cell places (sent back whole). */
    readonly view: JsonObject;
  }[];
}

/**
 * A host menu the conversation may arrange (ADR-0041): its label, its entries in the host's order
 * (reserved ones keep their place), whether it lists the organization's pages, and the draft's
 * arrangement of it (`null`: the usual menu).
 */
export interface MenuOutline {
  readonly name: string;
  readonly label: string;
  readonly entries: readonly {
    readonly id: string;
    readonly label: string;
    readonly reserved: boolean;
  }[];
  readonly pages: boolean;
  readonly profile: MenuProfile | null;
}

/** A build of a saved draft for review (ADR-0024). */
export interface DraftBuild {
  readonly id: string;
  readonly draftVersion: number;
  readonly state: 'building' | 'ready' | 'failed';
  readonly artifactDigest: string | null;
  readonly offer: string | null;
  readonly code: string | null;
  readonly reason: string | null;
  readonly publication: Publication | null;
}

/** A conversation as the relay shows it (ADR-0023). */
export interface AuthoringView {
  readonly conversation: {
    readonly id: string;
    readonly feature: string;
    readonly version: number;
    readonly state: 'open' | 'clarifying' | 'previewing';
    /** The installed revision it refines (ADR-0025); `null` for a new feature (ADR-0033). */
    readonly base: ConversationBase | null;
    /** Whether that is still the installed revision (a new feature: still unpublished). */
    readonly current: boolean;
    readonly turnsLeft: number;
  };
  readonly notice: string | null;
  readonly turns: readonly AuthoringTurn[];
  readonly installed: { readonly version: string; readonly preview: AuthoringPreview } | null;
  readonly draft: {
    readonly version: number;
    readonly planDigest: string;
    readonly preview: AuthoringPreview;
    readonly review: Review & {
      readonly uses: { readonly resources: readonly string[]; readonly actions: readonly string[] };
    };
    readonly changes: readonly ReviewChange[];
    readonly warnings: readonly string[];
    /** What edit mode changes (absent from an older relay: no edit mode). */
    readonly outline?: DraftOutline;
  } | null;
  /** The regions it may rearrange (absent from an older relay: none). */
  readonly regions?: readonly RegionOutline[];
  /** The menus it may arrange (absent from an older relay: none). */
  readonly menus?: readonly MenuOutline[];
  /** Builds of this conversation's drafts, newest first. */
  readonly candidates?: readonly DraftBuild[];
  /** The change Undo takes back (E3-b), if any. */
  readonly undo?: { readonly turnId: string; readonly changes: readonly string[] } | null;
}

/**
 * A draft someone saved that waits to be published (`GET authoring/conversations`): what a person
 * who may publish but not draft checks and publishes (D8).
 */
export interface SavedDraft {
  readonly conversation: string;
  readonly feature: string;
  /** The name the organization gave its own feature, or `null`. */
  readonly name: string | null;
  readonly draftVersion: number;
  readonly savedAt: string;
  /** Whether this person started the conversation (Studio says nothing more of who). */
  readonly yours: boolean;
}
