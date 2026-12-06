//! `POST /api/eachform/orgs/{org}/{*rest}`: the Console's same-origin Eachform host route (DF-1
//! spike), one catch-all as in a TS host (`/api/eachform/[...eachform]`). Only `slots` exists
//! yet. The checks run in the TS SDK's order (`browser-route.ts`): feature flag → CSRF header →
//! same origin → content type → size → strict parse → session user (401) → membership (404) →
//! slot → signed runtime call. Every failure is `{ "error": code }` (plus a `diagnosticId` for
//! `unavailable` and `internal`); runtime details stay in the server log.
//!
//! Laravel's `PreventRequestForgery` is lifted on this route (see `routes/web.rs`): the browser
//! client sends no Laravel token, and the SDK's own checks below are the CSRF defense, exactly
//! as for a TS host: a custom header a cross-site form cannot send, `Sec-Fetch-Site` and an
//! `Origin` allowlist that never trusts the `Host` header.

use eachform_protocol::{Limits, check_limits, parse_strict};
use laravel::config::Section;
use laravel::prelude::*;
use serde_json::json;

use crate::actions::eachform_host::{self, HostError};
use crate::config::console_features::ConsoleFeatures;
use crate::http::web;
use crate::models::User;
use crate::services::console_runtime;

/// The browser body's limits (the TS SDK's `BROWSER_SLOT_REQUEST_LIMITS`).
const BODY_LIMITS: Limits = Limits {
    max_bytes: 16_384,
    max_depth: 16,
};

pub async fn store(
    config: Section<ConsoleFeatures>,
    Params((org, rest)): Params<(String, String)>,
    request: Request,
) -> laravel::Result<Response> {
    // Off: the route does not exist, exactly as before the spike.
    if !config.enabled {
        return Err(laravel::abort(404));
    }
    Ok(match handle(&config, &org, &rest, &request).await {
        Ok(response) => response,
        Err(error) => failure(&error),
    })
}

async fn handle(config: &ConsoleFeatures, org: &str, rest: &str, request: &Request) -> Result<Response, HostError> {
    check_same_origin(config, request)?;
    if !is_json(request.header("content-type")) {
        return Err(HostError::new(
            "unsupported_media_type",
            "content-type is not application/json",
        ));
    }
    let bytes = request.content().map_or(&[][..], |bytes| bytes.as_ref());
    check_limits(bytes, BODY_LIMITS).map_err(|error| HostError::new("payload_too_large", error.to_string()))?;
    let body = parse_strict(bytes).map_err(|error| HostError::new("bad_request", error.to_string()))?;

    // Identity before any name lookup, so a guest gets the same 401 for every path and slot.
    let user: Option<User> = request
        .user()
        .await
        .map_err(|error| HostError::new("internal", error.to_string()))?;
    let user = user.ok_or_else(|| HostError::new("unauthenticated", "no session"))?;
    let (member, _) = web::member(&user, org)
        .await
        .map_err(|_| HostError::new("not_found", "not a member"))?;
    let trusted = eachform_host::trusted(&member);

    match rest {
        "slots" => {
            let (slot, slot_context) = eachform_host::browser_slot_request(&body)?;
            let version = eachform_host::look_up_slot(&slot, &slot_context)?;
            let runtime = console_runtime::resolve()
                .await
                .map_err(|error| HostError::new("unavailable", error.to_string()))?;
            let response =
                eachform_host::resolve_slot(config, &runtime, &trusted, &slot, version, slot_context).await?;
            Ok(json_response(StatusCode::OK, json!(response)))
        }
        _ => Err(HostError::new("not_found", format!("no host route {rest}"))),
    }
}

fn check_same_origin(config: &ConsoleFeatures, request: &Request) -> Result<(), HostError> {
    if request.header("x-eachform-request") != Some("1") {
        return Err(HostError::new("forbidden", "missing x-eachform-request header"));
    }
    if let Some(site) = request.header("sec-fetch-site")
        && site != "same-origin"
    {
        return Err(HostError::new("forbidden", format!("sec-fetch-site is {site}")));
    }
    let Some(origin) = request.header("origin") else {
        return Ok(());
    };
    let app_url = &laravel::config().app.url;
    let allowed = config.allowed_origins.as_deref().unwrap_or(app_url.as_str());
    if allowed.split(',').map(str::trim).any(|candidate| candidate == origin) {
        Ok(())
    } else {
        Err(HostError::new("forbidden", "origin not allowed"))
    }
}

fn is_json(content_type: Option<&str>) -> bool {
    let Some(value) = content_type else {
        return false;
    };
    let mut parts = value.split(';').map(|part| part.trim().to_ascii_lowercase());
    parts.next().as_deref() == Some("application/json")
        && parts.all(|parameter| !parameter.starts_with("charset=") || parameter == "charset=utf-8")
}

fn failure(error: &HostError) -> Response {
    let status = StatusCode::from_u16(error.status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let expose = matches!(error.code, "unavailable" | "internal");
    let diagnostic_id = expose.then(console_runtime::random_hex32);
    if expose {
        tracing::warn!(target: "eachform.console", code = error.code, diagnostic_id, detail = %error.log, "host route failed");
    } else {
        tracing::info!(target: "eachform.console", code = error.code, detail = %error.log, "host route refused");
    }
    let body = match diagnostic_id {
        Some(id) => json!({ "error": error.code, "diagnosticId": id }),
        None => json!({ "error": error.code }),
    };
    json_response(status, body)
}

fn json_response(status: StatusCode, body: serde_json::Value) -> Response {
    (status, Json(body))
        .into_response()
        .with_headers([("cache-control", "no-store"), ("x-content-type-options", "nosniff")])
}
