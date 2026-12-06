//! The value functions of `@eachform/protocol/values`, ported for a Rust host SDK so it runs the
//! same checks as the TS SDK (`protocol/fixtures/host-sdk/values/` holds the cases both must
//! pass):
//!
//! - [`evaluate`] and [`test`]: UI tree expressions and conditions (ADR-0037), with exact
//!   decimal arithmetic; [`walk_form_rules`]: which form fields are shown and required.
//! - [`request_day`]: the request's day for `now.today` in the host's time zone.
//! - [`is_calendar_date`] and [`is_utc_instant`]: the date and instant formats.
//!
//! Results are the same with and without `serde_json`'s `arbitrary_precision`: every JSON
//! number is read as the double `JSON.parse` would make of it ([`js_number`]).

mod dates;
mod decimal;
mod eval;
mod form_rules;
mod time_zone;

pub use dates::{is_calendar_date, is_utc_instant};
pub use eval::{EvalScope, EvalValue, evaluate, is_filled, js_number, resolve_binding, test};
pub use form_rules::{FormRules, form_field, walk_form_rules};
pub use time_zone::{RequestDay, is_known_time_zone, request_day};
