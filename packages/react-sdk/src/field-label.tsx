// The label of a default form field, with a visible "Required" note while the field must be
// filled in (ADR-0037). The note is for sighted users only: the control's native `required`
// already tells assistive technology, so the label's accessible name stays the field's name.

import type { ReactNode } from 'react';

export const REQUIRED_NOTE = 'Required';

export function FieldLabel({
  id,
  label,
  required,
}: {
  readonly id: string;
  readonly label: string;
  readonly required: boolean;
}): ReactNode {
  return (
    <label htmlFor={id} dir="auto">
      {label}
      {required ? (
        <span className="eachform-field__required" aria-hidden="true">
          {REQUIRED_NOTE}
        </span>
      ) : null}
    </label>
  );
}
