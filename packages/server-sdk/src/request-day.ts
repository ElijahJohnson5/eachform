// The request's day for trees that read `now.today` (ADR-0037).

import type { PanelNow, UiTree } from '@eachform/protocol';
import { requestDay } from '@eachform/protocol/values';

import type { TrustedContext } from './context.ts';

/** Whether a (validated) tree reads `now.today` anywhere. */
export function bindsToday(tree: UiTree): boolean {
  const visit = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(visit);
    if (typeof value !== 'object' || value === null) return false;
    if (Reflect.get(value, 'bind') === 'now.today') return true;
    return Object.values(value).some(visit);
  };
  return visit(tree.root);
}

/**
 * `{ now }` for a panel whose tree reads `now.today`, else nothing (so other panels stay byte for
 * byte as before). The day comes from this server's real clock, in the time zone the host's
 * trusted context names (UTC when it names none or an unknown one); never from the browser.
 * Wire values use real time, not the deadline clock.
 */
export function panelNow(tree: UiTree, context: TrustedContext): { now?: PanelNow } {
  return bindsToday(tree) ? { now: requestDay(Date.now(), context.timeZone) } : {};
}
