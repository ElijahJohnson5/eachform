//! The evaluator of UI tree expressions and conditions (protocol/README.md, "UI trees";
//! ADR-0037), as `packages/protocol/src/expression-eval.ts` evaluates them for the React
//! renderer, the live preview and the TS host SDK's submit checks. Nothing here runs code: a
//! binding is a walk over members of JSON objects, conditions are a fixed set of comparisons and
//! computations a fixed set of exact decimal operations. No clock: "today" is whatever the
//! scope carries (`now`).
//!
//! Numbers are what ECMAScript makes of them: every JSON number is read as the nearest double
//! (also with `serde_json`'s `arbitrary_precision`), and comparisons and arithmetic work on
//! doubles and exact decimals as the TS code does, so both features give the same results.

use serde_json::{Map, Number, Value};

use super::dates::{day_number, is_calendar_date, is_utc_instant};
use super::decimal::Decimal;
use super::time_zone::{RequestDay, instant_day};
use crate::{Computation, Condition, Expression, Literal};

/// A JSON number as `JSON.parse` reads it: the nearest double (±infinity when it overflows,
/// which only `arbitrary_precision` lets through).
#[must_use]
pub fn js_number(number: &Number) -> f64 {
    number
        .as_f64()
        .unwrap_or_else(|| number.to_string().parse().unwrap_or(f64::NAN))
}

/// A value as the evaluator sees it: a scalar, or an object or array read from data (which
/// display as nothing and are never equal to anything).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum EvalValue<'a> {
    /// `null`, also for anything missing.
    Null,
    /// `true` or `false`.
    Bool(bool),
    /// A number, as a double.
    Number(f64),
    /// Text.
    String(&'a str),
    /// An array read from data.
    Array(&'a [Value]),
    /// An object read from data.
    Object(&'a Map<String, Value>),
}

impl<'a> EvalValue<'a> {
    /// A JSON value as the evaluator reads it (numbers as doubles).
    #[must_use]
    pub fn from_json(value: &'a Value) -> Self {
        match value {
            Value::Null => Self::Null,
            Value::Bool(flag) => Self::Bool(*flag),
            Value::Number(number) => Self::Number(js_number(number)),
            Value::String(text) => Self::String(text),
            Value::Array(items) => Self::Array(items),
            Value::Object(members) => Self::Object(members),
        }
    }

    /// The value as JSON, as `JSON.stringify` writes it: an integral number within ±(2^53 − 1)
    /// as an integer (negative zero as `0`), a non-finite one as `null`.
    #[must_use]
    pub fn to_json(&self) -> Value {
        match *self {
            Self::Null => Value::Null,
            Self::Bool(flag) => Value::Bool(flag),
            Self::Number(number) => number_json(number),
            Self::String(text) => Value::String(text.to_owned()),
            Self::Array(items) => Value::Array(items.to_vec()),
            Self::Object(members) => Value::Object(members.clone()),
        }
    }
}

impl<'a> From<&'a Value> for EvalValue<'a> {
    fn from(value: &'a Value) -> Self {
        Self::from_json(value)
    }
}

/// A double as JSON (see [`EvalValue::to_json`]).
pub(crate) fn number_json(number: f64) -> Value {
    #[allow(clippy::cast_precision_loss)]
    let limit = crate::MAX_SAFE_INTEGER as f64;
    if number.fract() == 0.0 && number.abs() <= limit {
        #[allow(clippy::cast_possible_truncation)]
        let integer = number as i64;
        return Value::from(integer);
    }
    Number::from_f64(number).map_or(Value::Null, Value::Number)
}

/// What bindings resolve against: `data.*` (resolved resource outputs and records), `slot.*`
/// (the validated slot or route context), `item.*` inside a list item, `form.*` inside a form
/// (each field's current value, `null` when empty or hidden) and `now.today`.
#[derive(Debug, Clone)]
pub struct EvalScope<'a> {
    data: &'a Map<String, Value>,
    slot: &'a Map<String, Value>,
    item: Option<&'a Value>,
    form: Option<&'a Map<String, Value>>,
    now: Option<RequestDay>,
    /// `now` as bindings read it: `{"today": …}`, or `null` without a day.
    now_value: Value,
}

impl<'a> EvalScope<'a> {
    /// A scope outside lists and forms, without a request day.
    #[must_use]
    pub fn new(data: &'a Map<String, Value>, slot: &'a Map<String, Value>) -> Self {
        Self {
            data,
            slot,
            item: None,
            form: None,
            now: None,
            now_value: Value::Null,
        }
    }

    /// The scope inside a list item: `item.*` reads `item`.
    #[must_use]
    pub fn with_item(mut self, item: &'a Value) -> Self {
        self.item = Some(item);
        self
    }

    /// The scope inside a form: `form.<field>` reads the field's value in `form`.
    #[must_use]
    pub fn with_form(mut self, form: &'a Map<String, Value>) -> Self {
        self.form = Some(form);
        self
    }

    /// The scope with the request's day: `now.today`, and instants count as their day in its
    /// time zone.
    #[must_use]
    pub fn with_now(mut self, now: RequestDay) -> Self {
        let mut members = Map::new();
        members.insert("today".to_owned(), Value::String(now.today.clone()));
        self.now_value = Value::Object(members);
        self.now = Some(now);
        self
    }

    /// The request's day, if the scope has one.
    #[must_use]
    pub fn now(&self) -> Option<&RequestDay> {
        self.now.as_ref()
    }
}

/// Resolves a bind path. Each segment reads a member of an object, never an array index; a
/// missing member or a non-object on the way gives `Null`. The result may be an object or an
/// array: conditions see it as such.
#[must_use]
pub fn resolve_binding<'a>(path: &str, scope: &'a EvalScope<'_>) -> EvalValue<'a> {
    let mut segments = path.split('.');
    let mut current: &'a Map<String, Value> = match segments.next() {
        Some("data") => scope.data,
        Some("slot") => scope.slot,
        Some("form") => match scope.form {
            Some(form) => form,
            None => return EvalValue::Null,
        },
        Some("item") => match scope.item {
            Some(Value::Object(item)) => item,
            Some(item) => {
                return match segments.next() {
                    None => EvalValue::from_json(item),
                    Some(_) => EvalValue::Null,
                };
            }
            None => return EvalValue::Null,
        },
        Some("now") => match &scope.now_value {
            Value::Object(now) => now,
            _ => return EvalValue::Null,
        },
        _ => return EvalValue::Null,
    };
    let mut value: Option<&'a Value> = None;
    for segment in segments {
        if let Some(previous) = value {
            let Value::Object(members) = previous else {
                return EvalValue::Null;
            };
            current = members;
        }
        match current.get(segment) {
            Some(next) => value = Some(next),
            None => return EvalValue::Null,
        }
    }
    value.map_or(EvalValue::Object(current), EvalValue::from_json)
}

// --- Computations -------------------------------------------------------------------------------

/// The day number of a date or instant value (an instant counts as its day in the scope's time
/// zone), or `None`.
fn day_of(value: EvalValue<'_>, scope: &EvalScope<'_>) -> Option<i64> {
    let EvalValue::String(text) = value else {
        return None;
    };
    if is_calendar_date(text) {
        return day_number(text);
    }
    if is_utc_instant(text) {
        let zone = scope.now.as_ref().map(|now| now.time_zone.as_str());
        return day_number(&instant_day(text, zone));
    }
    None
}

fn decimal_of(expression: &Expression, scope: &EvalScope<'_>) -> Option<Decimal> {
    match evaluate(expression, scope) {
        EvalValue::Number(number) => Decimal::from_f64(number),
        _ => None,
    }
}

fn compute(computation: &Computation, scope: &EvalScope<'_>) -> Option<f64> {
    let operands: &[Expression] = match computation {
        Computation::Days([from, to]) => {
            let from = day_of(evaluate(from, scope), scope);
            let to = day_of(evaluate(to, scope), scope);
            #[allow(clippy::cast_precision_loss)]
            let days = (to? - from?) as f64;
            return Some(days);
        }
        Computation::Round(operand) => {
            return decimal_of(operand, scope)?
                .round_half_away_from_zero()
                .to_f64();
        }
        Computation::Add(operands) => operands,
        Computation::Sub(operands) | Computation::Mul(operands) => operands,
    };
    let mut values = operands
        .iter()
        .map(|operand| decimal_of(operand, scope))
        .collect::<Option<Vec<_>>>()?
        .into_iter();
    let first = values.next()?;
    let result = values.fold(first, |total, value| match computation {
        Computation::Sub(_) => total.subtract(&value),
        Computation::Mul(_) => total.multiply(&value),
        _ => total.add(&value),
    });
    result.to_f64()
}

/// The value of an expression: a literal, a binding or a computation (`Null` when a
/// computation has an operand of the wrong type or a result beyond ±(2^53 − 1)).
#[must_use]
pub fn evaluate<'a>(expression: &'a Expression, scope: &'a EvalScope<'_>) -> EvalValue<'a> {
    match expression {
        Expression::Literal(Literal::Null) => EvalValue::Null,
        Expression::Literal(Literal::Bool(flag)) => EvalValue::Bool(*flag),
        Expression::Literal(Literal::Number(number)) => EvalValue::Number(js_number(number)),
        Expression::Literal(Literal::String(text)) => EvalValue::String(text),
        Expression::Bind(binding) => resolve_binding(&binding.bind, scope),
        Expression::Compute(computation) => {
            compute(computation, scope).map_or(EvalValue::Null, EvalValue::Number)
        }
    }
}

// --- Conditions ---------------------------------------------------------------------------------

/// Strict JSON equality: same type and value, no coercion. Objects and arrays are never equal
/// to anything, not even themselves.
fn strict_equal(left: EvalValue<'_>, right: EvalValue<'_>) -> bool {
    match (left, right) {
        (EvalValue::Null, EvalValue::Null) => true,
        (EvalValue::Bool(a), EvalValue::Bool(b)) => a == b,
        (EvalValue::Number(a), EvalValue::Number(b)) => a == b,
        (EvalValue::String(a), EvalValue::String(b)) => a == b,
        _ => false,
    }
}

/// False for `null`, `false`, `0` and `""`; true for everything else, objects and arrays
/// included.
fn truthy(value: EvalValue<'_>) -> bool {
    match value {
        EvalValue::Null | EvalValue::Bool(false) | EvalValue::String("") => false,
        EvalValue::Number(number) => number != 0.0,
        _ => true,
    }
}

/// Evaluates a condition. `gt`/`lt` are false unless the left side is a number.
#[must_use]
pub fn test(condition: &Condition, scope: &EvalScope<'_>) -> bool {
    match condition {
        Condition::Eq([left, right]) => strict_equal(evaluate(left, scope), evaluate(right, scope)),
        Condition::Ne([left, right]) => {
            !strict_equal(evaluate(left, scope), evaluate(right, scope))
        }
        Condition::Gt(left, bound) => {
            matches!(evaluate(left, scope), EvalValue::Number(n) if n > js_number(bound))
        }
        Condition::Lt(left, bound) => {
            matches!(evaluate(left, scope), EvalValue::Number(n) if n < js_number(bound))
        }
        Condition::Truthy(value) => truthy(evaluate(value, scope)),
        Condition::Not(inner) => !test(inner, scope),
        Condition::All(items) => items.iter().all(|item| test(item, scope)),
        Condition::Any(items) => items.iter().any(|item| test(item, scope)),
    }
}

/// Whether a field value counts as filled in for `requiredWhen` (ADR-0037): present and not
/// `null`, `""` or `false` (`0` is filled in).
#[must_use]
pub fn is_filled(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}
