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

import { VALUE_TEXT, isFilled } from '@eachform/protocol/values';
import { use, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';

import type { ButtonPressSubmission, SubmitOutcome } from './client.ts';
import type { HostComponents } from './components.tsx';
import type { Scope } from './expressions.ts';
import { doneContext, doneMessage } from './form-done.ts';
import {
  FormContext,
  checkValues,
  collectFields,
  expectedVersionFor,
  fieldId,
  formRules,
  initialValues,
  submitterFor,
} from './form-fields.tsx';
import type { FormState } from './form-fields.tsx';
import {
  IDLE,
  PanelRuntimeContext,
  TEXT,
  applyProblemPanel,
  applyRefreshed,
  failureText,
  focusedIdWithin,
  problemText,
  refusalText,
  reportFailure,
  samePanel,
  useDomId,
  useFocusRequest,
} from './form-runtime.ts';
import type { PanelRuntime, Status } from './form-runtime.ts';
import { postPageNotice } from './page-notice.tsx';
import { usePageNavigate } from './page-routes.tsx';
import type { ButtonNode, FormNode, JsonObject, ValidPanel } from './protocol.ts';
import { pendingAfter } from './sequence-resume.ts';
import type { PendingAttempt } from './sequence-resume.ts';

export { PanelRuntimeContext } from './form-runtime.ts';
export type { PanelRuntime } from './form-runtime.ts';
export {
  Field,
  checkValues,
  collectFields,
  expectedVersionFor,
  formRules,
  initialValue,
  liveValue,
} from './form-fields.tsx';
export type { CheckedValues } from './form-fields.tsx';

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
  // Where a save leads (ADR-0039), when the host gave page routes.
  const navigate = usePageNavigate();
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
    sent: JsonObject,
  ): void => {
    switch (outcome.kind) {
      case 'ok': {
        applyRefreshed(active, outcome.panel);
        const saved = outcome.message ?? TEXT.saved;
        setStatus({ state: 'success', message: saved });
        // Back to the page the form belongs under, which says what was saved (ADR-0039).
        if (form.done !== undefined && navigate !== undefined) {
          const said = form.done.message && doneMessage(form.done.message, fields, sent);
          postPageNotice(form.done.page, said ?? saved);
          navigate(form.done.page, doneContext(form.done, scope));
          return;
        }
        requestFocus(returnFocus);
        return;
      }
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

  const rules = useMemo(() => formRules(form, values, scope), [form, values, scope]);

  const submit = async (): Promise<void> => {
    if (inFlight.current) return;
    // Hidden fields are not sent (ADR-0037); a shown field whose requiredWhen holds must be
    // filled in, with the server's own message.
    const shown = fields.filter((field) => !rules.hidden.has(field.name));
    const checked = checkValues(shown, values, scope, form.submit.saveRecord !== undefined);
    const failed: Record<string, string> = { ...checked.errors };
    for (const name of rules.required) {
      if (failed[name] === undefined && !isFilled(rules.values[name])) {
        failed[name] = VALUE_TEXT.required;
      }
    }
    if (Object.keys(failed).length > 0) {
      setErrors(failed);
      setStatus({ state: 'error', message: TEXT.checkFields });
      focusFirstError(failed);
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
      finish(outcome, active, returnFocus, sent);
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
      rules,
    }),
    [domId, values, errors, pending, rules],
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
          setStatus({ state: 'success', message: outcome.message ?? TEXT.done });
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
