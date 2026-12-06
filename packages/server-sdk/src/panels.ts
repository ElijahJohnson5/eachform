/**
 * Turning an authenticated `slot-resolution` panel into a `slot-response` panel, shared by the
 * slot route and the submit route (which refreshes the panel it wrote to).
 *
 * The runtime's resolution was validated as a protocol document before it gets here
 * (`resolveSlot`): its record reads name collections the panel carries, its forms fit those
 * collections (`checkTreeStorage`), its ids are record ids, its `forms` and `actions` are exactly
 * what the tree uses. Per panel, before any host code runs ({@link checkPanel}), the SDK adds the
 * host's own checks: every resource is in the slot's resource allowlist and registered; every
 * action the panel may trigger is in the slot's action allowlist and registered with the
 * version the runtime resolved; storage is configured when the panel reads records. Then,
 * bounded (per-request budget, concurrency limit, per-call deadline): resources run `authorize`
 * then `resolve`, and record reads go through the feature store ({@link StorageService}) scoped
 * to (app, environment, **trusted tenant**, **the panel's feature**, collection, id). A record
 * binds as the protocol `feature-record` (system fields and `body`) or `null`. Any failure drops
 * the whole panel; the browser never gets partial data.
 *
 * Records are host-authorized (WP-P2R finding 2, ADR-0012): a panel that reads or saves a record
 * renders only in a slot registered with `records.authorize`, only for collections the runtime
 * granted (the panel's `collections`) and, when the slot lists them, the slot's allowed
 * (feature, collection) pairs; every read asks `authorize` (exactly `true`, per-call deadline)
 * before the store is touched.
 *
 * Pages reach records through the page surface's **access classes** instead (ADR-0016): every
 * collection a page panel reads, lists, creates in or updates must declare `access` naming a
 * class registered on the surface that allows the operation; each list asks the class for
 * `list` (with the query's anchor, if it filters on it), each record read and each listed record
 * for `read` with the record's stored anchor (a list keeps only the records allowed, in
 * (createdAt, id) order, bounded). A record a page reads that does not exist or may not be read
 * drops the page panel, so the page is the same not-found as one that does not exist.
 */

import type { ResolvedPanel, SlotPanel } from '@eachform/protocol';

import { Limiter, withTimeout } from './async.ts';
import { Authorized } from './authorized.ts';
import {
  DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS,
  DEFAULT_MAX_RESOURCE_CALLS,
} from './browser-route.ts';
import { newDiagnosticId } from './context.ts';
import { NotJsonError, isJsonObject, toJsonData } from './json-data.ts';
import type { JsonObject, JsonValue } from './json-data.ts';
import { describeError } from './logger.ts';
import type { LogFields } from './logger.ts';
import { runAggregate } from './panel-aggregates.ts';
import { boardAccess } from './panel-boards.ts';
import { checkPanel } from './panel-checks.ts';
import type { CheckedPanel } from './panel-checks.ts';
import { readRecord, runQuery } from './panel-records.ts';
import { PanelDrop } from './panel-scope.ts';
import type { PanelScope } from './panel-scope.ts';
import { panelNow } from './request-day.ts';

export { PanelDrop } from './panel-scope.ts';
export type { DropReason, PanelScope } from './panel-scope.ts';
export { evaluate, findButton, findForm, formFields, walkTree } from './panel-tree.ts';
export type { FieldNode } from './panel-tree.ts';
export {
  anchorOf,
  authorizeAccess,
  authorizeRecord,
  checkPanel,
  pageAccess,
} from './panel-checks.ts';
export type { CheckedPanel, PageAccess } from './panel-checks.ts';
export { QUERY_SCAN_LIMIT } from './panel-records.ts';
export type { QueryResult } from './panel-records.ts';

// --- Running ------------------------------------------------------------------------------------

async function callResource(
  scope: PanelScope,
  feature: string,
  name: string,
  input: Readonly<Record<string, unknown>>,
): Promise<JsonObject> {
  const resource = scope.deps.resources.get(name);
  if (!resource) throw new PanelDrop('unknown_resource', { resource: name });
  const problems = resource.input.check(input);
  if (problems) {
    throw new PanelDrop('invalid_resource_input', { resource: name, detail: problems.join('; ') });
  }

  const value = await withTimeout(
    scope.resourceTimeoutMs,
    async (signal) => {
      const args = {
        tenantId: scope.context.tenantId,
        actor: scope.context.actor,
        context: scope.context,
        host: scope.host,
        input,
        feature,
        slot: scope.slot.name,
        traceId: scope.traceId,
        signal,
      };
      let allowed: unknown;
      try {
        allowed = await resource.authorize(args);
      } catch (error) {
        throw new PanelDrop('authorize_failed', {
          resource: name,
          detail: error instanceof Error ? error.name : typeof error,
        });
      }
      // Exactly `true`, or a grant made by `authorized(value)`; nothing else allows.
      if (allowed !== true && !Authorized.is(allowed)) {
        throw new PanelDrop('unauthorized', { resource: name });
      }
      const granted = allowed === true ? undefined : allowed.value;
      try {
        return await resource.resolve({ ...args, authorized: granted });
      } catch (error) {
        throw new PanelDrop('resolve_failed', {
          resource: name,
          detail: error instanceof Error ? error.name : typeof error,
        });
      }
    },
    () => new PanelDrop('resource_timeout', { resource: name }),
  );

  // `resolve` found nothing (e.g. the record disappeared after `authorize`): no panel.
  if (value === null || value === undefined) throw new PanelDrop('not_found', { resource: name });
  let output: JsonValue;
  try {
    output = toJsonData(value);
  } catch (error) {
    const detail = error instanceof NotJsonError ? error.message : 'not JSON';
    throw new PanelDrop('invalid_resource_output', { resource: name, detail });
  }
  // slot-response carries one JSON object per resource data key.
  if (!isJsonObject(output)) {
    throw new PanelDrop('invalid_resource_output', { resource: name, detail: 'not an object' });
  }
  const outputProblems = resource.output.check(output);
  if (outputProblems) {
    throw new PanelDrop('invalid_resource_output', {
      resource: name,
      detail: outputProblems.join('; '),
    });
  }
  return output;
}

/** Host calls and record reads one request may still make. */
export interface CallBudget {
  remaining: number;
}

/** A panel whose references passed every check and fit the budget, ready to run. */
export interface PanelPlan {
  readonly panel: ResolvedPanel;
  readonly fields: LogFields;
  readonly diagnosticId: string;
  readonly checked: CheckedPanel;
}

export function logDrop(scope: PanelScope, fields: LogFields, error: unknown): undefined {
  if (error instanceof PanelDrop) {
    scope.deps.logger.warn('eachform.slot.panel_dropped', {
      ...fields,
      reason: error.reason,
      ...error.subject,
    });
  } else {
    scope.deps.logger.error('eachform.slot.panel_dropped', {
      ...fields,
      reason: 'internal_error',
      detail: describeError(error),
    });
  }
  return undefined;
}

export function panelFields(
  scope: PanelScope,
  panel: ResolvedPanel,
  diagnosticId: string,
): LogFields {
  return {
    traceId: scope.traceId,
    diagnosticId,
    slot: scope.slot.name,
    feature: panel.feature,
    panelId: panel.panelId,
  };
}

/**
 * Checks a panel ({@link checkPanel}) and reserves its calls from the request budget (panels in
 * resolution order; a panel that does not fit is dropped whole). Synchronous, so the budget is
 * spent in a deterministic order.
 */
export function planPanel(
  scope: PanelScope,
  panel: ResolvedPanel,
  budget: CallBudget,
): PanelPlan | undefined {
  const diagnosticId = newDiagnosticId();
  const fields = panelFields(scope, panel, diagnosticId);
  try {
    const checked = checkPanel(scope, panel);
    // A form saves only a record one of the panel's record sources reads (protocol), so the
    // record reads and queries (each bounded) are all the storage calls.
    const calls = checked.entries.length;
    if (calls > budget.remaining) {
      throw new PanelDrop('resource_budget_exceeded', {
        detail: `${calls} calls, ${budget.remaining} left in this request`,
      });
    }
    budget.remaining -= calls;
    return { panel, fields, diagnosticId, checked };
  } catch (error) {
    return logDrop(scope, fields, error);
  }
}

/**
 * Runs a planned panel's resource calls and record reads through the request's limiter. Any
 * failing call drops the whole panel (the browser never receives partial data), and its calls
 * that have not started yet are skipped.
 */
export async function runPanel(
  scope: PanelScope,
  limiter: Limiter,
  plan: PanelPlan,
): Promise<SlotPanel | undefined> {
  const { panel, fields, diagnosticId, checked } = plan;
  let dropped = false;
  const limited = <T>(work: () => Promise<T>): Promise<T> =>
    limiter.run(async () => {
      // Promise.all already rejected with the first failure; this is never logged.
      if (dropped) throw new PanelDrop('resolve_failed', { detail: 'panel dropped' });
      try {
        return await work();
      } catch (error) {
        // Set before the limiter hands this slot to the next queued call.
        dropped = true;
        throw error;
      }
    });

  try {
    const values = await Promise.all(
      checked.entries.map(async (entry) => {
        if (entry.kind === 'resource') {
          const output = await limited(() =>
            callResource(scope, panel.feature, entry.call.resource, entry.call.input),
          );
          return [entry.key, output] as const;
        }
        if (entry.kind === 'query') {
          const { aggregate } = entry;
          const result = await limited(async () =>
            aggregate === undefined
              ? runQuery(scope, checked, panel.feature, entry.query, entry.order)
              : runAggregate(scope, checked, panel.feature, entry.query, aggregate),
          );
          return [entry.key, result] as const;
        }
        const record = await limited(() => readRecord(scope, checked, panel.feature, entry.record));
        return [entry.key, record] as const;
      }),
    );
    scope.deps.logger.info('eachform.slot.panel_served', fields);
    const boards = boardAccess(scope, panel, checked);
    return {
      feature: panel.feature,
      panelId: panel.panelId,
      diagnosticId,
      tree: panel.tree,
      data: Object.fromEntries(values),
      ...(boards === undefined ? {} : { boards }),
      ...panelNow(panel.tree, scope.context),
    };
  } catch (error) {
    return logDrop(scope, fields, error);
  }
}

/** Plans and runs panels with the route's bounded fan-out. */
export async function resolvePanels(
  scope: PanelScope,
  panels: readonly ResolvedPanel[],
): Promise<SlotPanel[]> {
  const { options } = scope.deps;
  // At most `maxResourceCallsPerRequest` host calls and record reads per browser request (whole
  // panels, in resolution order), at most `maxConcurrentResourceCalls` at once.
  const budget: CallBudget = {
    remaining: options.maxResourceCallsPerRequest ?? DEFAULT_MAX_RESOURCE_CALLS,
  };
  const plans = panels.map((panel) => planPanel(scope, panel, budget));
  const limiter = new Limiter(
    options.maxConcurrentResourceCalls ?? DEFAULT_MAX_CONCURRENT_RESOURCE_CALLS,
  );
  const resolved = await Promise.all(
    plans.map(async (plan) => (plan ? runPanel(scope, limiter, plan) : undefined)),
  );
  return resolved.filter((panel): panel is SlotPanel => panel !== undefined);
}
