'use client';

/**
 * Interactive nodes: forms with their fields, and action buttons (protocol/README.md, "UI trees"
 * and "Submitting").
 *
 * Field values live in React state, initialised from the tree's `value` expressions (usually
 * bound to a feature-storage record). The browser checks them against the field constraints
 * before sending, for quick feedback only: the host server re-resolves the slot and validates
 * the values against the form and the collection schema itself. A submission carries no tree,
 * identity or action input; the server derives all of it.
 */

import { createContext, use, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { Context, ReactNode } from 'react';

import type {
  EachformBrowserClient,
  ButtonPressSubmission,
  FormSubmission,
  PageFormSubmission,
  SubmitOutcome,
  SubmitProblem,
} from './client.ts';
import { SubmitRequestError } from './client.ts';
import type { HostComponents, SubmitState } from './components.tsx';
import type { EachformErrorEvent } from './events.ts';
import { evaluate } from './expressions.ts';
import type { Scope } from './expressions.ts';
import { LIMITS } from './protocol.ts';
import type {
  ButtonNode,
  FieldNode,
  FormNode,
  JsonObject,
  JsonValue,
  UiNode,
  ValidPanel,
} from './protocol.ts';
import { pendingAfter, transitionVersion } from './sequence-resume.ts';
import type { PendingAttempt } from './sequence-resume.ts';
import { isRecordSource, locatorKey } from './validate.ts';

// --- Panel runtime -----------------------------------------------------------------------------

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
  readonly onError: (event: EachformErrorEvent) => void;
}

/** Provided per panel by `FeatureSlot`; without it forms and buttons cannot submit. */
export const PanelRuntimeContext: Context<PanelRuntime | null> = createContext<PanelRuntime | null>(
  null,
);

// --- Text ----------------------------------------------------------------------------------------

/** Default English texts of the form runtime. */
const TEXT = {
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
} as const;

interface Status {
  readonly state: SubmitState;
  readonly message: string;
}

const IDLE: Status = { state: 'idle', message: '' };

/** A DOM-id-safe form of `useId()`, plus a readable suffix. */
function useDomId(prefix: string, suffix: string): string {
  return `${prefix}-${useId().replaceAll(/[^A-Za-z0-9_-]/g, '')}-${suffix}`;
}

/** The id of the focused element if it lies inside the element with id `containerId`. */
function focusedIdWithin(containerId: string): string | null {
  const active = document.activeElement;
  const container = document.getElementById(containerId);
  return active instanceof HTMLElement && active.id !== '' && container?.contains(active)
    ? active.id
    : null;
}

/** Moves focus to an element by id after the next commit (when it is enabled again). */
function useFocusRequest(): (id: string | null) => void {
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
function samePanel(value: ValidPanel, current: ValidPanel): boolean {
  return value.feature === current.feature && value.panelId === current.panelId;
}

/** Message for a refusal without usable problem text. */
function refusalText(status: number): string {
  if (status === 401 || status === 403) return TEXT.forbidden;
  if (status >= 500) return TEXT.failed;
  return TEXT.rejected;
}

/**
 * Shows the refreshed panel of a submit answer: `null` (the panel no longer renders) reloads the
 * slot; an unusable answer (`undefined`, or another panel) is reported and reloads the slot.
 */
function applyRefreshed(runtime: PanelRuntime, panel: ValidPanel | null | undefined): void {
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
function problemText(problem: SubmitProblem, fallback: string): string {
  if (problem.reasons.length > 0) return problem.reasons.map((reason) => reason.message).join(' ');
  return problem.detail ?? fallback;
}

/**
 * After a refusal that is not about the submitted values: show the refreshed panel the problem
 * carries (it shows what was saved, e.g. when the action failed after the record write).
 */
function applyProblemPanel(runtime: PanelRuntime, problem: SubmitProblem): void {
  if (problem.panel === undefined || problem.code === 'invalid_values') return;
  applyRefreshed(runtime, problem.panel);
}

function reportFailure(runtime: PanelRuntime, error: unknown): void {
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

function failureText(error: unknown): string {
  return error instanceof SubmitRequestError && error.code === 'network'
    ? TEXT.network
    : TEXT.failed;
}

// --- Fields --------------------------------------------------------------------------------------

/** A field's raw control value: text for inputs and selects, a boolean for checkboxes. */
type RawValue = string | boolean;

/** Every field of a form, in tree order (both branches of a `when`). */
export function collectFields(nodes: readonly UiNode[]): FieldNode[] {
  const out: FieldNode[] = [];
  const walk = (node: UiNode): void => {
    switch (node.type) {
      case 'checkbox':
      case 'input':
      case 'select':
        out.push(node);
        return;
      case 'stack':
        node.children.forEach(walk);
        return;
      case 'when':
        walk(node.then);
        if (node.else !== undefined) walk(node.else);
        return;
      default:
        // Lists, forms and buttons hold no fields of this form (the validator ensures it).
        return;
    }
  };
  nodes.forEach(walk);
  return out;
}

/** The control value a field starts with, from its `value` expression. */
export function initialValue(field: FieldNode, scope: Scope): RawValue {
  const value: JsonValue = field.value === undefined ? null : evaluate(field.value, scope);
  switch (field.type) {
    case 'checkbox':
      return value === true;
    case 'select':
      return typeof value === 'string' && field.options.some((option) => option.value === value)
        ? value
        : '';
    case 'input':
      if (field.inputType === 'number') return typeof value === 'number' ? String(value) : '';
      return typeof value === 'string' ? value : '';
    default:
      return '';
  }
}

function initialValues(fields: readonly FieldNode[], scope: Scope): Record<string, RawValue> {
  return Object.fromEntries(fields.map((field) => [field.name, initialValue(field, scope)]));
}

function codePoints(text: string): number {
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

export interface CheckedValues {
  /** Values to submit by field name. Empty numbers and unselected selects are left out. */
  readonly values: JsonObject;
  /** Error text by field name. */
  readonly errors: Readonly<Record<string, string>>;
}

/**
 * The browser-side checks, mirroring the field constraints: number syntax and `min`/`max`,
 * text length (`maxLength`, default 500 characters), select values among the options. A
 * convenience for the user only; the server checks the values again.
 */
export function checkValues(
  fields: readonly FieldNode[],
  raw: Readonly<Record<string, RawValue>>,
): CheckedValues {
  const values: Record<string, JsonValue> = {};
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const value = raw[field.name];
    if (field.type === 'checkbox') {
      values[field.name] = value === true;
      continue;
    }
    const text = typeof value === 'string' ? value : '';
    if (field.type === 'select') {
      if (text === '') continue;
      if (field.options.some((option) => option.value === text)) values[field.name] = text;
      else errors[field.name] = TEXT.chooseOption;
      continue;
    }
    if (field.inputType === 'text') {
      const max = field.maxLength ?? LIMITS.maxInputLength;
      if (codePoints(text) > max) errors[field.name] = TEXT.tooLong(max);
      else values[field.name] = text;
      continue;
    }
    if (text.trim() === '') continue;
    const number = Number(text);
    if (!Number.isFinite(number)) errors[field.name] = TEXT.enterNumber;
    else if (field.min !== undefined && number < field.min)
      errors[field.name] = TEXT.atLeast(field.min);
    else if (field.max !== undefined && number > field.max)
      errors[field.name] = TEXT.atMost(field.max);
    else values[field.name] = number;
  }
  return { values, errors };
}

/**
 * `expectedVersion` for a submission: the `version` of the record bound by the record source
 * that the form's `saveRecord` equals, or `null` when it bound `null` (no record yet).
 * `undefined` when the form saves no record, including a form that creates one with
 * `createRecord` (the request then has no `expectedVersion`).
 */
export function expectedVersionFor(form: FormNode, panel: ValidPanel): number | null | undefined {
  if (form.submit.steps !== undefined) return transitionVersion(form, panel);
  const target = form.submit.saveRecord;
  if (target === undefined) return undefined;
  const wanted = locatorKey(target);
  for (const [key, source] of Object.entries(panel.tree.data)) {
    if (isRecordSource(source) && locatorKey(source.record) === wanted) {
      const record = panel.data[key];
      const version = record?.['version'];
      return typeof version === 'number' ? version : null;
    }
  }
  return null;
}

/** The `expectedVersion` member of a submission: left out when the form saves no record. */
function versionMember(expectedVersion: number | null | undefined): {
  expectedVersion?: number | null;
} {
  return expectedVersion === undefined ? {} : { expectedVersion };
}

type Submitter = (
  formId: string,
  values: JsonObject,
  expectedVersion: number | null | undefined,
  idempotencyKey?: string,
) => Promise<SubmitOutcome>;

/**
 * How a form of this panel submits: to the page submit route for a page, to the slot submit
 * route otherwise; `undefined` when the client cannot submit.
 */
function submitterFor(runtime: PanelRuntime): Submitter | undefined {
  const { client, page, panel, slotContext } = runtime;
  if (page !== undefined) {
    const submitPageForm = client.submitPageForm?.bind(client);
    if (submitPageForm === undefined) return undefined;
    return (formId, values, expectedVersion, idempotencyKey) => {
      const submission: PageFormSubmission = {
        surface: page.surface,
        slug: page.slug,
        pageContext: slotContext,
        feature: panel.feature,
        pageId: panel.panelId,
        formId,
        values,
        ...versionMember(expectedVersion),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      };
      return submitPageForm(submission);
    };
  }
  const submitForm = client.submitForm?.bind(client);
  if (submitForm === undefined) return undefined;
  return (formId, values, expectedVersion) => {
    const submission: FormSubmission = {
      slot: runtime.slot,
      slotContext,
      feature: panel.feature,
      panelId: panel.panelId,
      formId,
      values,
      ...versionMember(expectedVersion),
    };
    return submitForm(submission);
  };
}

interface FormState {
  readonly domId: string;
  readonly values: Readonly<Record<string, RawValue>>;
  readonly errors: Readonly<Record<string, string>>;
  readonly pending: boolean;
  readonly setValue: (name: string, value: RawValue) => void;
}

const FormContext = createContext<FormState | null>(null);

const fieldId = (domId: string, name: string): string => `${domId}-field-${name}`;

/** One form field, bound to the enclosing form's state. */
export function Field({
  field,
  components,
}: {
  readonly field: FieldNode;
  readonly components: HostComponents;
}): ReactNode {
  const form = use(FormContext);
  // Unreachable for validated trees: fields only exist inside forms.
  if (form === null) return null;
  const id = fieldId(form.domId, field.name);
  const error = form.errors[field.name];
  const common = {
    id,
    name: field.name,
    label: field.label,
    disabled: form.pending,
    required: false,
    errorId: `${id}-error`,
    ...(error === undefined ? {} : { error }),
  };
  const value = form.values[field.name];
  const setValue = (next: RawValue): void => form.setValue(field.name, next);
  switch (field.type) {
    case 'checkbox': {
      const { Checkbox } = components;
      return <Checkbox {...common} checked={value === true} onChange={setValue} />;
    }
    case 'input': {
      const { Input } = components;
      return (
        <Input
          {...common}
          inputType={field.inputType}
          value={typeof value === 'string' ? value : ''}
          onChange={setValue}
          {...(field.inputType === 'text'
            ? field.maxLength === undefined
              ? {}
              : { maxLength: field.maxLength }
            : {
                ...(field.min === undefined ? {} : { min: field.min }),
                ...(field.max === undefined ? {} : { max: field.max }),
              })}
        />
      );
    }
    case 'select': {
      const { Select } = components;
      return (
        <Select
          {...common}
          value={typeof value === 'string' ? value : ''}
          options={field.options}
          placeholder={TEXT.placeholder}
          onChange={setValue}
        />
      );
    }
    default:
      return null;
  }
}

// --- Forms ---------------------------------------------------------------------------------------

export interface FormViewProps {
  readonly form: FormNode;
  readonly scope: Scope;
  readonly components: HostComponents;
  /** The form's rendered children (fields read their state from this form). */
  readonly children: ReactNode;
}

/**
 * A form: controlled field state, browser-side checks, one submission at a time, and the
 * outcome of the last one (saved, field errors, conflict, failure).
 */
export function FormView({ form, scope, components, children }: FormViewProps): ReactNode {
  const runtime = use(PanelRuntimeContext);
  const domId = useDomId('eachform-form', form.id);
  const statusId = `${domId}-status`;
  const fields = collectFields(form.children);

  // Values start from the bound data and start over whenever the panel data changes (a refreshed
  // panel after a submit, a reload after a conflict, a refetch of the slot).
  const [basis, setBasis] = useState(scope.data);
  const [values, setValues] = useState(() => initialValues(fields, scope));
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [status, setStatus] = useState<Status>(IDLE);
  /** The refreshed panel a conflict answer carried, shown on Reload. */
  const [conflictPanel, setConflictPanel] = useState<ValidPanel | null>(null);
  if (basis !== scope.data) {
    setBasis(scope.data);
    setValues(initialValues(fields, scope));
    setErrors({});
  }

  const inFlight = useRef(false);
  const resumeRef = useRef<PendingAttempt | undefined>(undefined);
  const requestFocus = useFocusRequest();
  const pending = status.state === 'pending';

  const focusFirstError = (failed: Readonly<Record<string, string>>): void => {
    const first = fields.find((field) => failed[field.name] !== undefined);
    requestFocus(first === undefined ? null : fieldId(domId, first.name));
  };

  const finish = (
    outcome: SubmitOutcome,
    active: PanelRuntime,
    returnFocus: string | null,
  ): void => {
    switch (outcome.kind) {
      case 'ok':
        applyRefreshed(active, outcome.panel);
        setStatus({ state: 'success', message: TEXT.saved });
        requestFocus(returnFocus);
        return;
      case 'conflict': {
        const { panel } = outcome.problem;
        setConflictPanel(
          panel !== undefined && panel !== null && samePanel(panel, active.panel) ? panel : null,
        );
        setStatus({ state: 'conflict', message: TEXT.conflict });
        requestFocus(returnFocus);
        return;
      }
      case 'rejected': {
        const { problem } = outcome;
        const failed: Record<string, string> = {};
        for (const entry of problem.fieldErrors) {
          if (fields.some((field) => field.name === entry.field)) {
            failed[entry.field] = entry.message;
          }
        }
        setErrors(failed);
        const message =
          Object.keys(failed).length > 0
            ? TEXT.checkFields
            : problemText(problem, refusalText(problem.status));
        setStatus({ state: 'error', message });
        applyProblemPanel(active, problem);
        if (Object.keys(failed).length > 0) focusFirstError(failed);
        else requestFocus(returnFocus);
        return;
      }
      default:
        return;
    }
  };

  const submit = async (): Promise<void> => {
    if (inFlight.current) return;
    const checked = checkValues(fields, values);
    if (Object.keys(checked.errors).length > 0) {
      setErrors(checked.errors);
      setStatus({ state: 'error', message: TEXT.checkFields });
      focusFirstError(checked.errors);
      return;
    }
    setErrors({});
    const send = runtime === null ? undefined : submitterFor(runtime);
    if (runtime === null || send === undefined) {
      setStatus({ state: 'error', message: TEXT.notConnected });
      return;
    }
    const active = runtime;
    // An incomplete action sequence is submitted again exactly as before (sequence-resume.ts).
    const resume = resumeRef.current;
    const sent = resume?.values ?? checked.values;
    const expectedVersion = resume
      ? resume.expectedVersion
      : expectedVersionFor(form, active.panel);
    inFlight.current = true;
    const returnFocus = focusedIdWithin(domId);
    setStatus({ state: 'pending', message: TEXT.saving });
    try {
      const outcome = await send(form.id, sent, expectedVersion, resume?.idempotencyKey);
      resumeRef.current = pendingAfter(outcome, sent, expectedVersion);
      finish(outcome, active, returnFocus);
    } catch (error) {
      reportFailure(active, error);
      setStatus({ state: 'error', message: failureText(error) });
      requestFocus(returnFocus);
    } finally {
      inFlight.current = false;
    }
  };

  const reload = (): void => {
    if (runtime === null) return;
    const patched = conflictPanel;
    setConflictPanel(null);
    setStatus(IDLE);
    const first = fields[0];
    requestFocus(first === undefined ? `${domId}-submit` : fieldId(domId, first.name));
    if (patched === null) runtime.reload();
    else runtime.replacePanel(patched);
  };

  const formState = useMemo<FormState>(
    () => ({
      domId,
      values,
      errors,
      pending,
      setValue: (name, value) => {
        setValues((current) => ({ ...current, [name]: value }));
        // Editing a field clears its error until the next submit.
        setErrors((current) => {
          if (current[name] === undefined) return current;
          const { [name]: _cleared, ...rest } = current;
          return rest;
        });
      },
    }),
    [domId, values, errors, pending],
  );

  const { Form, Button, SubmitStatus } = components;
  return (
    <FormContext value={formState}>
      <Form id={domId} pending={pending} statusId={statusId} onSubmit={() => void submit()}>
        {children}
        <SubmitStatus
          id={statusId}
          state={status.state}
          message={status.message}
          reloadLabel={TEXT.reload}
          {...(status.state === 'conflict' ? { onReload: reload } : {})}
        />
        <Button
          id={`${domId}-submit`}
          type="submit"
          label={form.submitLabel ?? TEXT.submit}
          pending={pending}
        />
      </Form>
    </FormContext>
  );
}

// --- Action buttons ------------------------------------------------------------------------------

export interface ActionButtonProps {
  readonly button: ButtonNode;
  readonly components: HostComponents;
}

/**
 * An action trigger outside forms, with an optional confirmation step. A press sends the
 * button's `id` only; the server takes the action and its input from its own tree.
 */
export function ActionButton({ button, components }: ActionButtonProps): ReactNode {
  const runtime = use(PanelRuntimeContext);
  const id = useDomId('eachform-action', 'button');
  const statusId = `${id}-status`;
  const [confirming, setConfirming] = useState(false);
  const [status, setStatus] = useState<Status>(IDLE);
  const inFlight = useRef(false);
  const requestFocus = useFocusRequest();
  const pending = status.state === 'pending';

  const run = async (): Promise<void> => {
    if (inFlight.current) return;
    if (runtime === null || runtime.client.pressButton === undefined) {
      setStatus({ state: 'error', message: TEXT.notConnected });
      return;
    }
    const active = runtime;
    const press: ButtonPressSubmission = {
      slot: active.slot,
      slotContext: active.slotContext,
      feature: active.panel.feature,
      panelId: active.panel.panelId,
      buttonId: button.id,
    };
    inFlight.current = true;
    setStatus({ state: 'pending', message: TEXT.working });
    try {
      const outcome = await runtime.client.pressButton(press);
      switch (outcome.kind) {
        case 'ok':
          applyRefreshed(active, outcome.panel);
          setStatus({ state: 'success', message: TEXT.done });
          break;
        case 'conflict':
          setStatus({ state: 'conflict', message: TEXT.conflict });
          break;
        default:
          setStatus({
            state: 'error',
            message: problemText(outcome.problem, refusalText(outcome.problem.status)),
          });
          applyProblemPanel(active, outcome.problem);
      }
    } catch (error) {
      reportFailure(active, error);
      setStatus({ state: 'error', message: failureText(error) });
    } finally {
      inFlight.current = false;
    }
  };

  const press = (): void => {
    if (inFlight.current) return;
    if (button.confirm === undefined) void run();
    else setConfirming(true);
  };

  const { Button, ConfirmDialog, SubmitStatus } = components;
  return (
    <>
      <Button
        id={id}
        type="button"
        label={button.label}
        pending={pending}
        describedBy={statusId}
        onClick={press}
      />
      {confirming && button.confirm !== undefined ? (
        <ConfirmDialog
          id={`${id}-confirm`}
          message={button.confirm}
          confirmLabel={button.label}
          cancelLabel={TEXT.cancel}
          onConfirm={() => {
            setConfirming(false);
            requestFocus(id);
            void run();
          }}
          onCancel={() => {
            setConfirming(false);
            requestFocus(id);
          }}
        />
      ) : null}
      <SubmitStatus
        id={statusId}
        state={status.state}
        message={status.message}
        reloadLabel={TEXT.reload}
        {...(status.state === 'conflict' && runtime !== null ? { onReload: runtime.reload } : {})}
      />
    </>
  );
}
