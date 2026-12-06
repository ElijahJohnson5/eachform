'use client';

// The panel runtime interactive nodes render in, their default texts, and focus, refresh and
// failure helpers shared by forms and action buttons.

import { createContext, useEffect, useId, useRef } from 'react';
import type { Context } from 'react';

import { SubmitRequestError } from './client.ts';
import type { EachformBrowserClient, SubmitProblem } from './client.ts';
import type { SubmitState } from './components.tsx';
import type { EachformErrorEvent } from './events.ts';
import type { JsonObject, ValidPanel } from './protocol.ts';

/** What interactive nodes need from the panel they are rendered in. */
export interface PanelRuntime {
  readonly client: EachformBrowserClient;
  /** The slot (for a page: `page:<slug>`, used in error events only). */
  readonly slot: string;
  /** The slot context, or a page's route context. */
  readonly slotContext: JsonObject;
  /**
   * Set for a feature page (`EachformPage`): forms submit to the page submit route naming the
   * page, instead of the slot submit route.
   */
  readonly page?: { readonly surface: string; readonly slug: string };
  /** The panel as currently shown. */
  readonly panel: ValidPanel;
  /** Shows `panel` (already validated, same feature and panel id) in place of this one. */
  readonly replacePanel: (panel: ValidPanel) => void;
  /** Fetches the whole slot again. */
  readonly reload: () => void;
  /** Tells the host a write saved ({@link useServerStateChange}). */
  readonly changed?: () => void;
  readonly onError: (event: EachformErrorEvent) => void;
}

/** Provided per panel by `FeatureSlot`; without it forms and buttons cannot submit. */
export const PanelRuntimeContext: Context<PanelRuntime | null> = createContext<PanelRuntime | null>(
  null,
);

/** Default English texts of the form runtime. */
export const TEXT = {
  submit: 'Submit',
  saving: 'Saving…',
  saved: 'Saved.',
  working: 'Working…',
  done: 'Done.',
  cancel: 'Cancel',
  reload: 'Reload',
  placeholder: 'Select…',
  checkFields: 'Check the highlighted fields.',
  notConnected: 'This form cannot be submitted here.',
  network: 'Could not reach the server. Your changes are kept; try again.',
  failed: 'Something went wrong. Your changes are kept; try again.',
  forbidden: 'You are not allowed to do this.',
  rejected: 'This could not be saved.',
  conflict: 'Someone else changed this record. Reload to see the latest version.',
  enterNumber: 'Enter a number.',
  chooseOption: 'Choose one of the options.',
  atLeast: (min: number): string => `Enter ${String(min)} or more.`,
  atMost: (max: number): string => `Enter ${String(max)} or less.`,
  tooLong: (max: number): string => `Use at most ${String(max)} characters.`,
  timeZone: (zone: string): string => `Your time zone: ${zone.replaceAll('_', ' ')}`,
  amountIn: (name: string, code: string, places: number): string =>
    `Currency: ${name === code ? code : `${name} (${code})`}, ${
      places === 0 ? 'whole amounts' : `up to ${String(places)} decimal places`
    }`,
} as const;

export interface Status {
  readonly state: SubmitState;
  readonly message: string;
}

export const IDLE: Status = { state: 'idle', message: '' };

/** A DOM-id-safe form of `useId()`, plus a readable suffix. */
export function useDomId(prefix: string, suffix: string): string {
  return `${prefix}-${useId().replaceAll(/[^A-Za-z0-9_-]/g, '')}-${suffix}`;
}

/** The id of the focused element if it lies inside the element with id `containerId`. */
export function focusedIdWithin(containerId: string): string | null {
  const active = document.activeElement;
  const container = document.getElementById(containerId);
  return active instanceof HTMLElement && active.id !== '' && container?.contains(active)
    ? active.id
    : null;
}

/** Moves focus to an element by id after the next commit (when it is enabled again). */
export function useFocusRequest(): (id: string | null) => void {
  const target = useRef<string | null>(null);
  useEffect(() => {
    const id = target.current;
    if (id === null) return;
    target.current = null;
    document.getElementById(id)?.focus();
  });
  return (id) => {
    target.current = id;
  };
}

/** A refreshed panel from a submit answer (already validated) for the same feature and panel. */
export function samePanel(value: ValidPanel, current: ValidPanel): boolean {
  return value.feature === current.feature && value.panelId === current.panelId;
}

/** Message for a refusal without usable problem text. */
export function refusalText(status: number): string {
  if (status === 401 || status === 403) return TEXT.forbidden;
  if (status >= 500) return TEXT.failed;
  return TEXT.rejected;
}

/**
 * Shows the refreshed panel of a submit answer: `null` (the panel no longer renders) reloads the
 * slot; an unusable answer (`undefined`, or another panel) is reported and reloads the slot.
 */
export function applyRefreshed(runtime: PanelRuntime, panel: ValidPanel | null | undefined): void {
  // Saved: what the host renders itself (its navigation, a cached page) may have changed too.
  runtime.changed?.();
  if (panel === null) {
    runtime.reload();
    return;
  }
  if (panel === undefined || !samePanel(panel, runtime.panel)) {
    runtime.onError({
      kind: 'invalid_panel',
      slot: runtime.slot,
      message: 'the submit route answered an invalid panel; reloading the slot',
      feature: runtime.panel.feature,
      panelId: runtime.panel.panelId,
      diagnosticId: runtime.panel.diagnosticId,
    });
    runtime.reload();
    return;
  }
  runtime.replacePanel(panel);
}

/**
 * The text for a refusal (the renderer rules of protocol/README.md, "Submitting"): the guard
 * reasons of `action_blocked`, otherwise the problem's `detail`, or the UI's own text when the
 * answer was not a usable problem. `version_conflict` and `invalid_values` with field errors
 * show the UI's own texts instead.
 */
export function problemText(problem: SubmitProblem, fallback: string): string {
  if (problem.reasons.length > 0) return problem.reasons.map((reason) => reason.message).join(' ');
  return problem.detail ?? fallback;
}

/**
 * After a refusal that is not about the submitted values: show the refreshed panel the problem
 * carries (it shows what was saved, e.g. when the action failed after the record write).
 */
export function applyProblemPanel(runtime: PanelRuntime, problem: SubmitProblem): void {
  if (problem.panel === undefined || problem.code === 'invalid_values') return;
  applyRefreshed(runtime, problem.panel);
}

export function reportFailure(runtime: PanelRuntime, error: unknown): void {
  runtime.onError({
    kind: 'submit_failed',
    slot: runtime.slot,
    message: error instanceof SubmitRequestError ? `submit failed: ${error.code}` : 'submit failed',
    feature: runtime.panel.feature,
    panelId: runtime.panel.panelId,
    diagnosticId: runtime.panel.diagnosticId,
    error,
  });
}

export function failureText(error: unknown): string {
  return error instanceof SubmitRequestError && error.code === 'network'
    ? TEXT.network
    : TEXT.failed;
}
