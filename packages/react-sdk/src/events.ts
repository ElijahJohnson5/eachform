export type AdaptiveErrorKind =
  /** The slot request failed (network, HTTP status, bad JSON, invalid envelope). */
  | 'request_failed'
  /** The slot context passed to `FeatureSlot` is not plain JSON. */
  | 'invalid_context'
  /** A panel or its tree failed client-side validation (also a refreshed panel after a submit). */
  | 'invalid_panel'
  /** A panel threw while rendering (e.g. inside a host component). */
  | 'render_failed'
  /** A form submission or action trigger got no usable answer (network, malformed response). */
  | 'submit_failed';

/**
 * A diagnostic event for host logging. Contains identifiers, codes and validation paths only,
 * never panel data, slot context or form values.
 */
export interface AdaptiveErrorEvent {
  readonly kind: AdaptiveErrorKind;
  readonly slot: string;
  readonly message: string;
  readonly diagnosticId?: string;
  readonly feature?: string;
  readonly panelId?: string;
  /** The underlying error, for `request_failed`, `render_failed` and `submit_failed`. */
  readonly error?: unknown;
}
