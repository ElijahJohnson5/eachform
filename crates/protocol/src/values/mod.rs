//! The value functions of `@eachform/protocol/values`, ported for a Rust host SDK so it runs the
//! same submit-time checks, record checks, list order and request day as the TS SDK
//! (`protocol/fixtures/host-sdk/values/` holds the cases both must pass):
//!
//! - [`evaluate`] and [`test`]: UI tree expressions and conditions (ADR-0037), with exact
//!   decimal arithmetic; [`walk_form_rules`]: which form fields are shown and required.
//! - [`kind_value_problem`] (a submitted form value), [`stored_kind_problem`] (a record write)
//!   and [`reference_choices`] (a reference field's options) for the field kinds of ADR-0035.
//! - [`compare_field_values`], [`compare_records`] and [`sort_records`]: record list order.
//! - [`request_day`]: the request's day for `now.today` in the host's time zone.
//! - [`is_calendar_date`] and [`is_utc_instant`]: the date and instant formats.
//!
//! Time semantics: a `date` is a calendar day `YYYY-MM-DD` (years 0001-9999, real days only)
//! without a time zone; a `dateTime` is an instant written exactly `YYYY-MM-DDTHH:MM:SS.sssZ`
//! in UTC; `money` is an integer number of minor units of the field's ISO 4217 currency.
//!
//! Results are the same with and without `serde_json`'s `arbitrary_precision`: every JSON
//! number is read as the double `JSON.parse` would make of it ([`js_number`]).
//!
//! Not ported (the renderer's, not a host's): money parsing and input text, and date display.

mod dates;
mod decimal;
mod eval;
mod fields;
mod form_rules;
mod money;
mod order;
mod time_zone;

pub use dates::{is_calendar_date, is_utc_instant};
pub use eval::{EvalScope, EvalValue, evaluate, is_filled, js_number, resolve_binding, test};
pub use fields::{
    DEFAULT_TEXT_AREA_LENGTH, KindFieldSpec, MAX_REFERENCE_CHOICES, ReferenceChoice,
    kind_value_problem, reference_choices, stored_kind_problem, value_text,
};
pub use form_rules::{FormRules, form_field, walk_form_rules};
pub use money::{currency_digits, format_money, minor_to_decimal};
pub use order::{
    OrderableRecord, RecordOrder, compare_code_units, compare_field_values, compare_records,
    sort_records,
};
pub use time_zone::{RequestDay, is_known_time_zone, request_day};
