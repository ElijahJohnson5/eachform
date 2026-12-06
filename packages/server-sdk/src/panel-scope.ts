// Why a panel drops, and the scope a panel is checked and run in.

import type { SlotHandlerDependencies } from './browser-route.ts';
import type { TrustedContext } from './context.ts';
import type { RegisteredAccessClass, RegisteredPageSurface, RegisteredSlot } from './registry.ts';

export type DropReason =
  | 'unknown_resource'
  | 'resource_not_allowed_in_slot'
  | 'invalid_resource_input'
  | 'unauthorized'
  | 'not_found'
  | 'authorize_failed'
  | 'resolve_failed'
  | 'resource_timeout'
  | 'invalid_resource_output'
  | 'resource_budget_exceeded'
  | 'unknown_action'
  | 'action_not_allowed_in_slot'
  | 'action_version_mismatch'
  | 'storage_not_configured'
  | 'invalid_collection'
  | 'record_read_failed'
  | 'record_timeout'
  | 'records_not_allowed_in_slot'
  | 'collection_not_allowed_in_slot'
  | 'collection_not_granted'
  | 'record_unauthorized'
  | 'record_authorize_failed'
  | 'record_authorize_timeout'
  | 'queries_not_allowed_in_slot'
  | 'creates_not_allowed_in_slot'
  | 'collection_without_access'
  | 'access_class_unknown'
  | 'operation_not_allowed';

interface DropSubject {
  readonly resource?: string;
  readonly action?: string;
  readonly collection?: string;
  readonly detail?: string;
}

export class PanelDrop extends Error {
  readonly reason: DropReason;
  readonly subject: DropSubject;
  /** The host's reason for a refusal ({@link denied}), shown to the person who asked. */
  readonly said: string | undefined;

  constructor(reason: DropReason, subject: DropSubject = {}, said?: string) {
    super(reason);
    this.reason = reason;
    this.subject = subject;
    this.said = said;
  }
}

export interface PanelScope {
  readonly deps: SlotHandlerDependencies;
  readonly slot: RegisteredSlot;
  /** Validated against the slot's context schema; the runtime resolved with the same value. */
  readonly slotContext: Readonly<Record<string, unknown>>;
  readonly context: TrustedContext;
  /** The host's own object from `resolveContext`; only ever passed to host code. */
  readonly host: unknown;
  readonly traceId: string;
  readonly resourceTimeoutMs: number;
  /** Set for a page panel: records go through this surface's access classes. */
  readonly page?: RegisteredPageSurface | undefined;
}

/** Where a panel's access classes come from: its page surface, or a slot that has some. */
export interface AccessSurface {
  readonly name: string;
  readonly accessClasses: ReadonlyMap<string, RegisteredAccessClass>;
}

/** The page surface of a page panel, or the slot of a slot panel when it has access classes. */
export function accessSurface(scope: PanelScope): AccessSurface | undefined {
  if (scope.page) return scope.page;
  const { accessClasses } = scope.slot;
  return accessClasses && accessClasses.size > 0
    ? { name: scope.slot.name, accessClasses }
    : undefined;
}
