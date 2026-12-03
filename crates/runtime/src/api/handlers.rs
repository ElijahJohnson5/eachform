//! Request handling: routing, authentication, the three endpoints.

use std::collections::BTreeMap;
use std::sync::{Arc, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use adaptive_protocol::{
    Binding, DataRequest, DataRequestTemplate, Document, Expression, GuardEnvelope, HealthStatus,
    HookDefinition, Literal, PROTOCOL_VERSION, RuntimeHealth, SlotRequest, Stage, decode,
};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::{Body, Bytes};
use hyper::header::{
    CACHE_CONTROL, CONTENT_ENCODING, CONTENT_LENGTH, CONTENT_TYPE, HeaderMap, HeaderValue,
};
use hyper::{Method, Request, Response, StatusCode};
use serde::Serialize;
use serde_json::{Map, Value};
use tracing::{debug, info, warn};

use adaptive_protocol::signing::{self, SigningError};

use super::auth::Keys;
use super::host;
use super::replay::{self, NonceCheck};
use super::server::ConnectionHandle;
use super::{ApiOptions, Runtime};
use crate::drafts::{
    self, DataSource, RecordRef, ResolvedAction, ResolvedForm, ResolvedPanel, ResolvedRecord,
    ResolvedSource, SlotResolution,
};
use crate::installations::{Installation, Installations, semver};
use crate::sandbox::{CancelToken, GuardOutcome, Limits, UnavailableKind, evaluate_hook};

/// Health route.
pub(crate) const HEALTH_PATH: &str = "/v1/health";
/// Guard evaluation route.
pub(crate) const EVALUATE_GUARD_PATH: &str = "/v1/evaluate-guard";
/// Slot resolution route.
pub(crate) const RESOLVE_SLOT_PATH: &str = "/v1/resolve-slot";

/// Most panels in one `slot-resolution`: the schema's `maxItems` for `panels`
/// (`protocol/schemas/slot-resolution.schema.json`; a test pins the two together).
const MAX_PANELS: usize = 16;

/// Largest serialized `slot-resolution`: the protocol's pre-parse limit, less room for the
/// envelope (generation and trace id).
const MAX_RESOLUTION_BYTES: usize = Document::SlotResolution.limits().max_bytes - 1024;

/// A response body.
pub(crate) type ResponseBody = Full<Bytes>;

impl Runtime {
    /// Handles one request. Never panics and never echoes request content.
    pub async fn handle<B>(&self, request: Request<B>) -> Response<ResponseBody>
    where
        B: Body<Data = Bytes> + Send + 'static,
        B::Error: std::error::Error + Send + Sync + 'static,
    {
        let started = Instant::now();
        let path = request.uri().path().to_owned();
        let method = request.method().clone();
        let response = match (path.as_str(), &method) {
            (HEALTH_PATH, &Method::GET) => {
                let allowed_hosts = &self.inner.options.allowed_hosts;
                if host::allowed(request.headers(), request.uri(), allowed_hosts) {
                    self.health()
                } else {
                    error(StatusCode::MISDIRECTED_REQUEST, "host_not_allowed")
                }
            }
            (EVALUATE_GUARD_PATH | RESOLVE_SLOT_PATH, &Method::POST) => {
                let mut seal = None;
                let response = self.authenticated(request, &mut seal).await;
                match seal {
                    Some(seal) => seal.apply(&self.inner.keys, response).await,
                    None => response,
                }
            }
            (HEALTH_PATH | EVALUATE_GUARD_PATH | RESOLVE_SLOT_PATH, _) => {
                error(StatusCode::METHOD_NOT_ALLOWED, "method_not_allowed")
            }
            _ => error(StatusCode::NOT_FOUND, "not_found"),
        };
        if path != HEALTH_PATH {
            info!(
                %method,
                path = %route_label(&path),
                status = response.status().as_u16(),
                elapsed_ms = elapsed_ms(started),
                "request"
            );
        }
        response
    }

    /// Authenticates and serves a signed route. Sets `seal` once the request signature has
    /// verified: from then on, every response is MACed (`protocol/README.md`, "Signed
    /// responses").
    async fn authenticated<B>(
        &self,
        request: Request<B>,
        seal: &mut Option<ResponseSeal>,
    ) -> Response<ResponseBody>
    where
        B: Body<Data = Bytes> + Send + 'static,
        B::Error: std::error::Error + Send + Sync + 'static,
    {
        let options = &self.inner.options;
        let (parts, body) = request.into_parts();
        // The signed path never carries a query, and v1 bodies are never content-encoded.
        if parts.uri.query().is_some() {
            return error(StatusCode::BAD_REQUEST, "query_not_allowed");
        }
        if parts.headers.contains_key(CONTENT_ENCODING) {
            return error(StatusCode::BAD_REQUEST, "content_encoding_not_supported");
        }
        // Canonical order: headers, key, timestamp, signature, nonce.
        let headers = match SignatureHeaders::from(
            parts.method.as_str(),
            parts.uri.path(),
            &parts.headers,
            &self.inner.keys,
            &self.inner.freshness,
        ) {
            Ok(headers) => headers,
            Err(reason) => return unauthorized(reason, None),
        };
        let body = match read_body(&parts.headers, body, options).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        let body_sha256 = signing::body_sha256_hex(&body);
        let signing_string = signing::signing_string(
            parts.method.as_str(),
            parts.uri.path(),
            &headers.timestamp,
            &headers.nonce,
            &body_sha256,
        );
        let Ok(signing_string) = signing_string else {
            return unauthorized("unsignable request", Some(&headers.key_id));
        };
        if !self
            .inner
            .keys
            .verify(&headers.key_id, &signing_string, &headers.signature)
        {
            return unauthorized("signature mismatch", Some(&headers.key_id));
        }
        *seal = Some(ResponseSeal {
            key_id: headers.key_id.clone(),
            method: parts.method.as_str().to_owned(),
            path: parts.uri.path().to_owned(),
            timestamp: headers.timestamp.clone(),
            nonce: headers.nonce.clone(),
            request_body_sha256: body_sha256,
        });
        // Recorded only after a valid signature, so unsigned traffic cannot fill the cache;
        // remembered while the timestamp is acceptable, in the key's and tenant's partition.
        let tenant = replay::tenant_of(&body);
        let check = self
            .inner
            .replay
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .check_and_insert_for(
                &headers.key_id,
                tenant.as_deref(),
                &headers.nonce,
                self.inner.freshness.expiry(headers.timestamp_ms),
                now_ms(),
            );
        match check {
            NonceCheck::Fresh => {
                // A valid signed request: the connection leaves the unauthenticated budget.
                if let Some(connection) = parts.extensions.get::<ConnectionHandle>() {
                    connection.authenticate();
                }
            }
            NonceCheck::Replayed => return unauthorized("nonce replayed", Some(&headers.key_id)),
            NonceCheck::Full => {
                warn!(key_id = %headers.key_id, "replay cache full for this tenant; refusing request");
                return error(StatusCode::SERVICE_UNAVAILABLE, "replay_cache_full");
            }
            NonceCheck::KeyFull => {
                warn!(key_id = %headers.key_id, "replay cache full for this key; refusing request");
                return error(StatusCode::SERVICE_UNAVAILABLE, "replay_cache_full");
            }
        }

        let Some(installations) = self.installations() else {
            warn!("installation state unknown; refusing request");
            return error(
                StatusCode::SERVICE_UNAVAILABLE,
                "installation_state_unknown",
            );
        };
        let path = parts.uri.path();
        let handled = async {
            if path == EVALUATE_GUARD_PATH {
                self.evaluate_guard(&installations, body).await
            } else {
                self.resolve_slot(&installations, &body)
            }
        };
        match tokio::time::timeout(options.request_timeout, handled).await {
            Ok(response) => response,
            Err(_) => {
                warn!(path, "request timed out");
                error(StatusCode::SERVICE_UNAVAILABLE, "timeout")
            }
        }
    }

    fn health(&self) -> Response<ResponseBody> {
        let runtime_version = env!("CARGO_PKG_VERSION").to_owned();
        let health = match self.installations() {
            Some(installations) => RuntimeHealth::Known {
                status: HealthStatus::Ok,
                protocol: PROTOCOL_VERSION,
                generation: installations.generation(),
                runtime_version,
            },
            None => RuntimeHealth::Unknown {
                status: HealthStatus::Ok,
                protocol: PROTOCOL_VERSION,
                runtime_version,
            },
        };
        json(StatusCode::OK, &health)
    }

    async fn evaluate_guard(
        &self,
        installations: &Arc<Installations>,
        body: Bytes,
    ) -> Response<ResponseBody> {
        let started = Instant::now();
        let envelope: GuardEnvelope = match decode(&body) {
            Ok(envelope) => envelope,
            Err(error) => {
                debug!(stage = %error.stage(), "guard envelope rejected");
                let code = if error.stage() == Stage::Limits {
                    "body_too_large"
                } else {
                    "invalid_envelope"
                };
                return self::error(StatusCode::BAD_REQUEST, code);
            }
        };
        let generation = installations.generation();
        let outcome = self.evaluate(installations, &envelope, body).await;
        let wire = outcome.to_evaluation_outcome(generation, envelope.context.trace_id.as_str());
        let (kind, unavailable) = match &outcome {
            GuardOutcome::Allowed => ("allowed", None),
            GuardOutcome::Denied { .. } => ("denied", None),
            GuardOutcome::Unavailable(u) => ("unavailable", Some(u)),
        };
        info!(
            trace_id = %envelope.context.trace_id,
            hook = %envelope.hook,
            generation,
            outcome = kind,
            unavailable_kind = unavailable.map(|u| wire_name(&u.unavailability.kind)),
            unavailable_feature = unavailable.and_then(|u| u.unavailability.feature.clone()),
            reasons = match &wire {
                adaptive_protocol::EvaluationOutcome::Allowed { reasons, .. }
                | adaptive_protocol::EvaluationOutcome::Denied { reasons, .. }
                | adaptive_protocol::EvaluationOutcome::Unavailable { reasons, .. } => reasons.len(),
            },
            elapsed_ms = elapsed_ms(started),
            "guard evaluated"
        );
        if let Some(unavailable) = unavailable {
            // Sanitized host-side diagnostic; may quote guest text, never the input.
            debug!(trace_id = %envelope.context.trace_id, detail = %unavailable.detail, "guard unavailable");
        }
        json(StatusCode::OK, &wire)
    }

    async fn evaluate(
        &self,
        installations: &Installations,
        envelope: &GuardEnvelope,
        body: Bytes,
    ) -> GuardOutcome {
        let invalid =
            |detail: &str| GuardOutcome::call_unavailable(UnavailableKind::InvalidInput, detail);
        let context = &envelope.context;
        if context.app_id != installations.app_id()
            || context.environment != installations.environment()
        {
            return invalid("context is for another app or environment");
        }
        let Some(hook) = installations.hook(&envelope.hook) else {
            return invalid("hook is not in the contract");
        };
        if hook.version != envelope.hook_version {
            return invalid("hook version does not match the contract");
        }
        let input = Value::Object(envelope.input.clone());
        if let Err(detail) = installations.validate(&hook.input, &input) {
            return invalid(&format!("input does not match the hook schema: {detail}"));
        }
        let guards = installations.guards(&context.tenant_id, &envelope.hook, &hook.version);
        let limits = hook_limits(&self.inner.options, hook);

        // Per-tenant admission before the global permit (WP-P1R finding 3, `admission`): a
        // tenant's excess waits on its own gate, never in the global queue.
        let tenant = format!("{} {}", context.app_id, context.tenant_id);
        let admitted = tokio::time::timeout(limits.total_timeout, async {
            let tenant_permit = self.inner.tenant_evaluations.acquire(&tenant).await?;
            let permit = self.inner.evaluations.acquire().await.ok()?;
            Some((tenant_permit, permit))
        })
        .await;
        let Ok(Some(permit)) = admitted else {
            return GuardOutcome::call_unavailable(
                UnavailableKind::Timeout,
                "no evaluation slot within the hook budget",
            );
        };
        let cancel = CancelToken::new();
        let _cancel_on_drop = CancelOnDrop(cancel.clone());
        let task =
            tokio::task::spawn_blocking(move || evaluate_hook(&guards, &body, &limits, &cancel));
        let outcome = task.await;
        drop(permit);
        outcome.unwrap_or_else(|_| {
            GuardOutcome::call_unavailable(UnavailableKind::Trap, "evaluation task failed")
        })
    }

    fn resolve_slot(&self, installations: &Installations, body: &[u8]) -> Response<ResponseBody> {
        let started = Instant::now();
        let request: SlotRequest = match decode(body) {
            Ok(request) => request,
            Err(invalid) => {
                debug!(stage = %invalid.stage(), "slot request rejected");
                return error(StatusCode::BAD_REQUEST, "invalid_slot_request");
            }
        };
        let trace_id = request.context.trace_id.clone();
        let rejected = |code: &'static str| {
            info!(%trace_id, slot = %request.slot, reason = code, "slot request rejected");
            error(StatusCode::BAD_REQUEST, code)
        };
        if request.context.app_id != installations.app_id()
            || request.context.environment != installations.environment()
        {
            return rejected("context_mismatch");
        }
        let Some(slot) = installations.slot(&request.slot) else {
            return rejected("unknown_slot");
        };
        if slot.version != request.slot_version {
            return rejected("slot_version_mismatch");
        }
        let slot_context = Value::Object(request.slot_context.clone());
        if installations
            .validate(&slot.context, &slot_context)
            .is_err()
        {
            return rejected("invalid_slot_context");
        }

        let mut panels: Vec<ResolvedPanel> = installations
            .installations(&request.context.tenant_id)
            .iter()
            .filter_map(|install| panel_for(installations, install, &request, &slot.permissions))
            .collect();
        if panels.len() > MAX_PANELS {
            warn!(
                %trace_id,
                slot = %request.slot,
                installed = panels.len(),
                "more panels than a slot resolution may carry; keeping the first by feature id"
            );
            panels.truncate(MAX_PANELS);
        }
        // Phase 2 panels carry collection declarations, so sixteen of them could exceed the
        // receiver's byte limit; keep the first that fit, like the panel cap.
        let fitting = fitting_panels(&panels, MAX_RESOLUTION_BYTES);
        if fitting < panels.len() {
            warn!(
                %trace_id,
                slot = %request.slot,
                installed = panels.len(),
                kept = fitting,
                "panels exceed the slot resolution byte limit; keeping the first by feature id"
            );
            panels.truncate(fitting);
        }
        info!(
            %trace_id,
            slot = %request.slot,
            generation = installations.generation(),
            panels = panels.len(),
            elapsed_ms = elapsed_ms(started),
            "slot resolved"
        );
        let resolution = SlotResolution {
            generation: installations.generation(),
            trace_id,
            panels,
        };
        json(StatusCode::OK, &resolution)
    }
}

/// The sandbox budget for one hook: the configured limits, capped by the contract's
/// `deadlineMs` (ADR-0006: 100 ms per hook, 50 ms per guard, at most 8 guards).
fn hook_limits(options: &ApiOptions, hook: &HookDefinition) -> Limits {
    let mut limits = options.limits.clone();
    if options.contract_deadlines {
        let deadline = Duration::from_millis(u64::from(hook.deadline_ms));
        limits.total_timeout = limits.total_timeout.min(deadline);
        limits.timeout = limits.timeout.min(limits.total_timeout);
    }
    limits
}

/// How many of `panels`, from the first, fit in `max_bytes` of serialized resolution.
fn fitting_panels(panels: &[ResolvedPanel], max_bytes: usize) -> usize {
    let mut total = 0_usize;
    for (index, panel) in panels.iter().enumerate() {
        // A panel that cannot be serialized cannot be sent either.
        let size = serde_json::to_vec(panel).map_or(usize::MAX, |bytes| bytes.len() + 1);
        total = total.saturating_add(size);
        if total > max_bytes {
            return index;
        }
    }
    panels.len()
}

/// The feature's panel for the requested slot, or `None` if it has none or must be withheld:
///
/// - its manifest's slot range does not admit the version, or the installation lacks a
///   permission the slot needs;
/// - a data resource is not in `requires.resources`, needs a permission the installation lacks,
///   or its substituted input does not match the resource's input schema;
/// - a record source or `saveRecord` uses a collection the installation is not granted, or its
///   substituted record id is not a valid record id;
/// - an action a form or button triggers is not admitted by `requires.actions`, is not in the
///   contract, or needs a permission the installation lacks.
///
/// Phase 2 panels also list the collections they use, their forms and the actions they may
/// trigger (all checked here; the SDK checks them again).
fn panel_for(
    installations: &Installations,
    install: &Installation,
    request: &SlotRequest,
    slot_permissions: &[String],
) -> Option<ResolvedPanel> {
    let panel = install.panel(&request.slot)?;
    let feature = install.feature_id();
    let withheld = |reason: &str| {
        warn!(
            trace_id = %request.context.trace_id,
            slot = %request.slot,
            feature,
            reason,
            "panel withheld"
        );
        None
    };
    let manifest = install.manifest();
    let granted = |permissions: &[String]| permissions.iter().all(|p| install.grants().contains(p));
    let admits = manifest
        .requires
        .slots
        .get(&request.slot)
        .is_some_and(|range| semver::satisfies(range, &request.slot_version));
    if !admits {
        return withheld("slot version not admitted by the manifest");
    }
    if !granted(slot_permissions) {
        return withheld("slot permission not granted");
    }
    let mut collections = BTreeMap::new();
    let mut record = |reference: &RecordRef| -> Result<ResolvedRecord, &'static str> {
        let name = &reference.collection;
        let Some(declared) = install.collection(name) else {
            return Err("collection not declared by the feature's storage");
        };
        if !install.collection_granted(name) {
            return Err("collection not granted");
        }
        let id = match expression_value(&reference.id, &request.slot_context) {
            Value::String(id) if drafts::is_record_id(&id) => id,
            _ => return Err("record id does not match the record id pattern"),
        };
        collections.insert(name.clone(), declared.clone());
        Ok(ResolvedRecord {
            collection: name.clone(),
            id,
        })
    };

    let mut data = BTreeMap::new();
    for (key, source) in &panel.tree.data {
        let template = match source {
            DataSource::Resource(template) => template,
            DataSource::Record(source) => match record(&source.record) {
                Ok(record) => {
                    data.insert(key.clone(), ResolvedSource::Record { record });
                    continue;
                }
                Err(reason) => return withheld(reason),
            },
        };
        if !manifest.requires.resources.contains_key(&template.resource) {
            return withheld("resource not in requires.resources");
        }
        let Some(resource) = installations.resource(&template.resource) else {
            return withheld("resource not in the contract");
        };
        if !granted(&resource.permissions) {
            return withheld("resource permission not granted");
        }
        let call = substitute_slot_bindings(template, &request.slot_context);
        let input = Value::Object(call.input);
        if installations.validate(&resource.input, &input).is_err() {
            return withheld("resource input does not match its schema");
        }
        let Value::Object(input) = input else {
            return withheld("resource input is not an object");
        };
        data.insert(
            key.clone(),
            ResolvedSource::Resource(DataRequest {
                resource: call.resource,
                input,
            }),
        );
    }

    let mut forms = BTreeMap::new();
    for form in &panel.summary.forms {
        let save_record = match form.submit.save_record.as_ref().map(&mut record) {
            None => None,
            Some(Ok(record)) => Some(record),
            Some(Err(reason)) => return withheld(reason),
        };
        let then_action = form
            .submit
            .then_action
            .as_ref()
            .map(|call| call.name.clone());
        forms.insert(
            form.id.clone(),
            ResolvedForm {
                save_record,
                then_action,
            },
        );
    }

    let mut actions = BTreeMap::new();
    for (name, _input) in panel.summary.actions() {
        let Some(action) = installations.action(name) else {
            return withheld("action not in the contract");
        };
        let admitted = manifest
            .requires
            .actions
            .get(name)
            .is_some_and(|range| semver::satisfies(range, &action.version));
        if !admitted {
            return withheld("action not admitted by requires.actions");
        }
        if !granted(&action.permissions) {
            return withheld("action permission not granted");
        }
        actions.insert(
            name.to_owned(),
            ResolvedAction {
                version: action.version.clone(),
            },
        );
    }

    Some(ResolvedPanel {
        feature: feature.to_owned(),
        panel_id: panel.panel_id.clone(),
        tree: panel.tree.clone(),
        data,
        collections,
        forms,
        actions,
    })
}

/// A literal, or a `slot.*` binding looked up in the slot context (missing gives `null`).
fn expression_value(expression: &Expression, slot_context: &Map<String, Value>) -> Value {
    match expression {
        Expression::Bind(Binding { bind }) => slot_value(bind, slot_context),
        Expression::Literal(literal) => literal_value(literal),
    }
}

/// The resource call of a UI tree data template, with its `{"bind": "slot.<field>…"}` inputs
/// looked up in `slot_context` (`protocol/README.md`, "UI trees"): each segment reads an object
/// member, and a missing member or a non-object on the way gives `null`. The `ui-tree` schema
/// admits only literals and `slot.*` bindings here.
fn substitute_slot_bindings(
    template: &DataRequestTemplate,
    slot_context: &Map<String, Value>,
) -> DataRequest {
    let input = template
        .input
        .iter()
        .map(|(field, expression)| {
            let value = match expression {
                Expression::Bind(Binding { bind }) => slot_value(bind, slot_context),
                Expression::Literal(literal) => literal_value(literal),
            };
            (field.clone(), value)
        })
        .collect();
    DataRequest {
        resource: template.resource.clone(),
        input,
    }
}

fn slot_value(path: &str, slot_context: &Map<String, Value>) -> Value {
    let Some(path) = path.strip_prefix("slot.") else {
        return Value::Null;
    };
    let mut segments = path.split('.');
    let mut current = segments.next().and_then(|key| slot_context.get(key));
    for key in segments {
        current = current.and_then(|value| value.as_object()?.get(key));
    }
    current.cloned().unwrap_or(Value::Null)
}

fn literal_value(literal: &Literal) -> Value {
    match literal {
        Literal::Null => Value::Null,
        Literal::Bool(value) => Value::Bool(*value),
        Literal::Number(value) => Value::Number(value.clone()),
        Literal::String(value) => Value::String(value.clone()),
    }
}

/// Cancels the sandbox evaluation when the request future is dropped (client went away).
struct CancelOnDrop(CancelToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

/// The four signature headers, checked for shape, key and clock skew (no body needed).
struct SignatureHeaders {
    key_id: String,
    timestamp: String,
    timestamp_ms: u64,
    nonce: String,
    signature: String,
}

impl SignatureHeaders {
    /// Step 1 to 3 of the canonical order: every header present once and matching its pattern,
    /// a known key, a fresh timestamp (within the skew and not before the runtime started). The
    /// field patterns are the protocol's: the method, path, timestamp and nonce are checked by
    /// building a string to sign with the empty body's hash, before the body is read (the
    /// signature header's own shape is checked by [`signing::verify`]).
    fn from(
        method: &str,
        path: &str,
        headers: &HeaderMap,
        keys: &Keys,
        freshness: &replay::Freshness,
    ) -> Result<Self, &'static str> {
        let key_id = single(headers, signing::HEADER_KEY_ID)?;
        let timestamp = single(headers, signing::HEADER_TIMESTAMP)?;
        let nonce = single(headers, signing::HEADER_NONCE)?;
        let signature = single(headers, signing::HEADER_SIGNATURE)?;
        let empty_body = signing::body_sha256_hex(b"");
        match signing::signing_string(method, path, timestamp, nonce, &empty_body) {
            Ok(_) => {}
            Err(SigningError::Nonce) => return Err("malformed nonce"),
            Err(SigningError::Timestamp) => return Err("malformed timestamp"),
            Err(_) => return Err("unsignable request"),
        }
        if !signing::is_key_id(key_id) || !keys.contains(key_id) {
            return Err("unknown key");
        }
        let timestamp_ms =
            signing::parse_timestamp(timestamp).map_err(|_| "malformed timestamp")?;
        freshness.check(timestamp_ms, now_ms())?;
        Ok(Self {
            key_id: key_id.to_owned(),
            timestamp: timestamp.to_owned(),
            timestamp_ms,
            nonce: nonce.to_owned(),
            signature: signature.to_owned(),
        })
    }
}

/// The verified request a response answers, for the response MAC (`protocol/README.md`,
/// "Signed responses"). Exists only once the request signature has verified.
struct ResponseSeal {
    key_id: String,
    method: String,
    path: String,
    timestamp: String,
    nonce: String,
    request_body_sha256: String,
}

impl ResponseSeal {
    /// Adds `x-adaptive-key-id` and `x-adaptive-response-signature` over the status and the exact
    /// body bytes that are sent. A 401 (a replayed nonce) is never MACed. If the MAC cannot be
    /// computed (impossible for fields that verified), the response goes out without it and the
    /// SDK fails closed.
    async fn apply(self, keys: &Keys, response: Response<ResponseBody>) -> Response<ResponseBody> {
        if response.status() == StatusCode::UNAUTHORIZED {
            return response;
        }
        let (mut parts, body) = response.into_parts();
        let bytes = match body.collect().await {
            Ok(collected) => collected.to_bytes(),
            Err(never) => match never {},
        };
        let response_body_sha256 = signing::body_sha256_hex(&bytes);
        let input = signing::ResponseSigningInput {
            key_id: &self.key_id,
            status: parts.status.as_u16(),
            method: &self.method,
            path: &self.path,
            timestamp: &self.timestamp,
            nonce: &self.nonce,
            request_body_sha256: &self.request_body_sha256,
            response_body_sha256: &response_body_sha256,
        };
        let signature = input
            .signing_string()
            .ok()
            .and_then(|input| keys.sign_response(&self.key_id, &input))
            .and_then(|signature| HeaderValue::from_str(&signature).ok());
        match (signature, HeaderValue::from_str(&self.key_id)) {
            (Some(signature), Ok(key_id)) => {
                parts.headers.insert(signing::HEADER_KEY_ID, key_id);
                parts
                    .headers
                    .insert(signing::HEADER_RESPONSE_SIGNATURE, signature);
            }
            _ => tracing::error!("response could not be signed; sending it without a MAC"),
        }
        Response::from_parts(parts, Full::new(bytes))
    }
}

/// Exactly one visible-ASCII value of `name`.
fn single<'a>(headers: &'a HeaderMap, name: &str) -> Result<&'a str, &'static str> {
    let mut values = headers.get_all(name).iter();
    match (values.next(), values.next()) {
        (Some(value), None) => value.to_str().map_err(|_| "malformed signature header"),
        (None, _) => Err("missing signature header"),
        (Some(_), Some(_)) => Err("repeated signature header"),
    }
}

/// Reads the body: `content-length` is checked first, then the stream is cut at the limit and
/// bounded in time. Every failure is a 400.
async fn read_body<B>(
    headers: &HeaderMap,
    body: B,
    options: &ApiOptions,
) -> Result<Bytes, Response<ResponseBody>>
where
    B: Body<Data = Bytes> + Send + 'static,
    B::Error: std::error::Error + Send + Sync + 'static,
{
    let max = options.max_body_bytes;
    if let Some(length) = headers.get(CONTENT_LENGTH) {
        let length = length.to_str().ok().and_then(|v| v.parse::<u64>().ok());
        match length {
            Some(length) if length <= max as u64 => {}
            Some(_) => return Err(error(StatusCode::BAD_REQUEST, "body_too_large")),
            None => return Err(error(StatusCode::BAD_REQUEST, "invalid_content_length")),
        }
    }
    let collected =
        tokio::time::timeout(options.body_read_timeout, Limited::new(body, max).collect()).await;
    match collected {
        Ok(Ok(collected)) => Ok(collected.to_bytes()),
        Ok(Err(cause)) => {
            let too_large = cause
                .downcast_ref::<http_body_util::LengthLimitError>()
                .is_some();
            Err(error(
                StatusCode::BAD_REQUEST,
                if too_large {
                    "body_too_large"
                } else {
                    "body_unreadable"
                },
            ))
        }
        Err(_) => Err(error(StatusCode::BAD_REQUEST, "body_timeout")),
    }
}

/// 401 with an empty body. The reason is logged, never returned.
fn unauthorized(reason: &'static str, key_id: Option<&str>) -> Response<ResponseBody> {
    warn!(reason, key_id, "request rejected: unauthorized");
    let mut response = Response::new(Full::new(Bytes::new()));
    *response.status_mut() = StatusCode::UNAUTHORIZED;
    no_store(response)
}

/// `{"error": code}` with `status`.
fn error(status: StatusCode, code: &'static str) -> Response<ResponseBody> {
    json(status, &serde_json::json!({ "error": code }))
}

fn json<T: Serialize>(status: StatusCode, value: &T) -> Response<ResponseBody> {
    let (status, bytes) = match serde_json::to_vec(value) {
        Ok(bytes) => (status, bytes),
        Err(_) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            br#"{"error":"internal"}"#.to_vec(),
        ),
    };
    let mut response = Response::new(Full::new(Bytes::from(bytes)));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    no_store(response)
}

fn no_store(mut response: Response<ResponseBody>) -> Response<ResponseBody> {
    response
        .headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Known routes are logged as is; anything else as `other`, so probes cannot fill logs with
/// arbitrary text.
fn route_label(path: &str) -> &'static str {
    match path {
        HEALTH_PATH => HEALTH_PATH,
        EVALUATE_GUARD_PATH => EVALUATE_GUARD_PATH,
        RESOLVE_SLOT_PATH => RESOLVE_SLOT_PATH,
        _ => "other",
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, duration_ms)
}

fn duration_ms(duration: Duration) -> u64 {
    u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)
}

/// Milliseconds since `started`, to the microsecond.
fn elapsed_ms(started: Instant) -> f64 {
    (started.elapsed().as_secs_f64() * 1_000_000.0).round() / 1000.0
}

/// The protocol's name for an unavailable kind, e.g. `invalid_input`.
fn wire_name(kind: &UnavailableKind) -> String {
    serde_json::to_value(kind)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use adaptive_protocol::{FailurePolicy, HookMode};

    use super::*;

    fn hook(deadline_ms: u32) -> HookDefinition {
        HookDefinition {
            version: "1.0.0".into(),
            description: "test".into(),
            mode: HookMode::Guard,
            input: "Input".into(),
            failure_policy: FailurePolicy::Deny,
            deadline_ms,
        }
    }

    #[test]
    fn hook_budget_is_capped_by_the_contract_deadline() {
        let options = ApiOptions::default();
        let limits = hook_limits(&options, &hook(100));
        assert_eq!(limits.total_timeout, Duration::from_millis(100));
        assert_eq!(limits.timeout, Duration::from_millis(50));
        assert_eq!(limits.max_guards, 8);
        let limits = hook_limits(&options, &hook(30));
        assert_eq!(limits.total_timeout, Duration::from_millis(30));
        assert_eq!(limits.timeout, Duration::from_millis(30));
        let relaxed = ApiOptions {
            contract_deadlines: false,
            ..ApiOptions::default()
        };
        assert_eq!(
            hook_limits(&relaxed, &hook(30)).total_timeout,
            Duration::from_millis(100)
        );
    }

    #[test]
    fn substitutes_slot_bindings() {
        let template: DataRequestTemplate = serde_json::from_value(serde_json::json!({
            "resource": "jobs.get",
            "input": {
                "jobId": { "bind": "slot.jobId" },
                "deep": { "bind": "slot.a.b" },
                "throughArray": { "bind": "slot.list.length" },
                "missing": { "bind": "slot.nope" },
                "lit": 3,
                "text": "x",
                "none": null
            }
        }))
        .unwrap();
        let context = serde_json::json!({ "jobId": "job_123", "a": { "b": true }, "list": [1] });
        let call = substitute_slot_bindings(&template, context.as_object().unwrap());
        assert_eq!(call.resource, "jobs.get");
        assert_eq!(
            Value::Object(call.input),
            serde_json::json!({
                "jobId": "job_123",
                "deep": true,
                "throughArray": null,
                "missing": null,
                "lit": 3,
                "text": "x",
                "none": null
            })
        );
    }

    #[test]
    fn max_panels_is_the_schema_bound() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../protocol/schemas/slot-resolution.schema.json");
        let schema: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(
            schema["properties"]["panels"]["maxItems"],
            serde_json::json!(MAX_PANELS)
        );
    }

    #[test]
    fn unknown_paths_are_logged_as_other() {
        assert_eq!(route_label("/v1/health"), HEALTH_PATH);
        assert_eq!(route_label("/\u{1b}[31mx"), "other");
        assert_eq!(wire_name(&UnavailableKind::InvalidInput), "invalid_input");
    }
}
