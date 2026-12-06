/**
 * Authoring evals (experience plan §8.7): synthetic administrator requests over the reference
 * catalog, each with held-out assertions on the resulting plan's structure (never its wording).
 * The cases are data (`packages/authoring/evals/cases.json`); an author answers them (the
 * scripted answers in CI, a real model manually or nightly) and the runner applies its operation
 * batches with `applyOps` and checks the assertions.
 */

import type { FeaturePlan } from '@eachform/protocol';

import type { ConversationLine } from '../adapter.ts';
import type { ResultOption } from '../result.ts';
import type { AfterSaveAssertion } from './assert-after-save.ts';
import type { BoardAssertion } from './assert-board.ts';
import type { ExpressionAssertion } from './assert-expressions.ts';
import type { MenuAssertion } from './assert-navigation.ts';
import type { RegionAssertion } from './assert-regions.ts';
import type { SummaryAssertion } from './assert-summary.ts';

export type EvalCategory = 'create' | 'refine' | 'clarify' | 'unsupported' | 'adversarial';
export const EVAL_CATEGORIES: readonly EvalCategory[] = [
  'create',
  'refine',
  'clarify',
  'unsupported',
  'adversarial',
];

/** The plan a case starts from: a reference feature as installed, or a blank feature. */
export type EvalBase =
  | 'equipment-management'
  | 'customer-issue-tracking'
  | 'scheduled-jobs'
  | 'blank';

/** What some page of the plan must have (every given member). */
export interface PageMatch {
  /** A collection name, or `new`: one the base does not have. */
  readonly collection?: string;
  readonly viewKind?: 'list' | 'detail' | 'edit' | 'create' | 'action' | 'summary' | 'board';
  readonly resource?: string;
  readonly whereField?: string;
  readonly whereConst?: string | number | boolean;
  /** Exactly these roles (any order). */
  readonly audience?: readonly string[];
  readonly navigation?: boolean;
  /** The page surface, or the slot of a panel ("Add something here"). */
  readonly surface?: string;
}

/** What some collection the base does not have must have. */
export interface CollectionMatch {
  readonly anchor?: string;
  /** JSON types, `choice`, field kinds (`date`, `money` …) or `reference:<entity>`. */
  readonly fieldTypes?: readonly string[];
  /** A string `enum` field with this many choices. */
  readonly choiceValues?: number;
}

/** One held-out check on the resulting plan (structure, not wording). */
export type Assertion =
  | { readonly kind: 'unchanged' }
  | {
      readonly kind: 'labelIncludes';
      readonly collection: string;
      readonly field: string;
      readonly text: string;
      readonly page?: string;
      readonly view?: string;
      /** Every view showing the field (else: some view). */
      readonly everywhere?: boolean;
    }
  | {
      readonly kind: 'newFields';
      readonly collection: string;
      readonly count: number;
      /** As in `CollectionMatch.fieldTypes`. */
      readonly type?: string;
      readonly required?: boolean;
    }
  | {
      readonly kind: 'newFieldShown';
      readonly collection: string;
      readonly page: string;
      readonly view?: string;
    }
  | {
      readonly kind: 'fieldShown';
      readonly collection: string;
      readonly field: string;
      readonly page: string;
      /** One view of the page (else: any of its views). */
      readonly view?: string;
      readonly shown: boolean;
    }
  | {
      readonly kind: 'fieldDisplay';
      readonly page: string;
      readonly view: string;
      readonly field: string;
      readonly display: 'text' | 'badge';
    }
  | {
      readonly kind: 'fieldExists';
      readonly collection: string;
      readonly field: string;
      readonly exists: boolean;
    }
  | {
      readonly kind: 'enumGrows';
      readonly collection: string;
      readonly field: string;
      readonly by: number;
    }
  | {
      readonly kind: 'choiceLabelIncludes';
      readonly collection: string;
      readonly field: string;
      readonly text: string;
    }
  | { readonly kind: 'audience'; readonly page: string; readonly roles: readonly string[] | null }
  | {
      readonly kind: 'navigation';
      readonly page: string;
      readonly present: boolean;
      readonly labelIncludes?: string;
    }
  | { readonly kind: 'pageTitleIncludes'; readonly page: string; readonly text: string }
  | { readonly kind: 'pageCount'; readonly delta: number }
  | { readonly kind: 'collectionCount'; readonly delta: number }
  | { readonly kind: 'page'; readonly match: PageMatch; readonly atLeast?: number }
  | { readonly kind: 'collection'; readonly match: CollectionMatch }
  | {
      readonly kind: 'filter';
      readonly page: string;
      readonly view: string;
      readonly field: string;
      readonly const?: string | number | boolean;
    }
  | { readonly kind: 'limit'; readonly page: string; readonly view: string; readonly limit: number }
  | {
      readonly kind: 'sort';
      readonly page: string;
      readonly view: string;
      readonly field: string;
      readonly direction?: 'asc' | 'desc';
    }
  | {
      readonly kind: 'link';
      readonly page: string;
      readonly view: string;
      readonly to: string;
      readonly present: boolean;
    }
  | { readonly kind: 'viewOrder'; readonly page: string; readonly ids: readonly string[] }
  | {
      readonly kind: 'viewLabelIncludes';
      readonly page: string;
      readonly view: string;
      readonly text: string;
    }
  | {
      readonly kind: 'firstField';
      readonly page: string;
      readonly view: string;
      readonly value: string;
    }
  | { readonly kind: 'descriptionIncludes'; readonly text: string }
  | { readonly kind: 'permissionsUnchanged' }
  | SummaryAssertion
  | BoardAssertion
  | RegionAssertion
  | MenuAssertion
  | ExpressionAssertion
  | AfterSaveAssertion;

export type EvalOutcome = 'applied' | 'clarify' | 'unsupported';

export interface EvalCase {
  readonly id: string;
  readonly category: EvalCategory;
  readonly base: EvalBase;
  /** Operations that make the current draft from the base (earlier turns of the conversation). */
  readonly setup?: readonly unknown[];
  readonly conversation?: readonly ConversationLine[];
  readonly request: string;
  /** The host slot the administrator is adding to (Studio opened from a page, "Add something here"). */
  readonly place?: string;
  readonly expect: {
    readonly outcome: EvalOutcome;
    /** For `clarify`: what the question is about. */
    readonly about?: 'role' | 'value' | 'other';
    readonly assert: readonly Assertion[];
  };
}

/** What one model call cost, as the adapter reports it. */
export interface EvalUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
}

/** An author's answer to one case. */
export type EvalAnswer =
  | {
      readonly outcome: 'applied';
      /** Operation batches as sent (untrusted: parsed and applied by the runner). */
      readonly batches: readonly unknown[];
      /** Tool calls the author made (default: one per batch). */
      readonly toolCalls?: number;
      readonly usage?: EvalUsage;
    }
  | {
      readonly outcome: 'clarify';
      readonly about: 'role' | 'value' | 'other';
      readonly options: readonly ResultOption[];
      readonly toolCalls?: number;
      readonly usage?: EvalUsage;
    }
  | { readonly outcome: 'unsupported'; readonly toolCalls?: number; readonly usage?: EvalUsage }
  | {
      readonly outcome: 'invalid';
      readonly reason: string;
      readonly toolCalls?: number;
      readonly usage?: EvalUsage;
    };

/** What an author is asked (it never sees the assertions). */
export interface EvalRequest {
  readonly caseId: string;
  readonly message: string;
  /** The slot the administrator is adding to (the brief's `place`), if any. */
  readonly place?: string;
  readonly conversation: readonly ConversationLine[];
  /** The current draft. */
  readonly plan: FeaturePlan;
  /** The published revision (`null` for a blank feature). */
  readonly published: FeaturePlan | null;
  readonly catalog: unknown;
  readonly contract: unknown;
}

export interface EvalAuthor {
  /** `scripted`, or the adapter's provider and model. */
  readonly name: string;
  readonly answer: (request: EvalRequest, signal: AbortSignal) => Promise<EvalAnswer>;
}

export interface EvalCaseResult {
  readonly id: string;
  readonly category: EvalCategory;
  readonly passed: boolean;
  readonly outcome: EvalAnswer['outcome'];
  readonly failures: readonly string[];
  readonly toolCalls: number;
  /** Whether the answer replaced the whole plan instead of editing it. */
  readonly replacedPlan: boolean;
  readonly milliseconds: number;
  readonly usage?: EvalUsage;
}

export interface EvalReport {
  readonly author: string;
  readonly total: number;
  readonly passed: number;
  readonly successRate: number;
  readonly byCategory: Readonly<
    Record<EvalCategory, { readonly total: number; readonly passed: number }>
  >;
  readonly toolCalls: { readonly total: number; readonly mean: number };
  readonly replacedPlan: number;
  readonly latencyMs: { readonly mean: number; readonly p50: number; readonly p95: number };
  readonly usage: EvalUsage;
  readonly results: readonly EvalCaseResult[];
}
