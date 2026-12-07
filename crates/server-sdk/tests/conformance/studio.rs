//! Runs the Studio relay cases (`studio.json`, as `studio.ts`): a server built from the case's
//! registrations with `studio` on, a scripted control plane and (with authoring) a scripted
//! engine process, then one browser request to `handle`.

use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use eachform_server::{
    Actor, HostError, Resolved, StudioAuthor, StudioAuthoringOptions, StudioControlPlane,
    StudioEngine, StudioOptions, TrustedContext,
};
use serde_json::{Value, json};

use crate::operations::APP_ORIGIN;
use crate::registrations::{Host, builder_for, registrations};
use crate::studio_servers::{
    BROKER_TOKEN, ENGINE_KEY_ID, ENGINE_SECRET, start_control_plane, start_engine,
};
use crate::support::{Bindings, mismatches, str_of};

const RECORDED: [&str; 5] = [
    "content-type",
    "cache-control",
    "x-content-type-options",
    "x-accel-buffering",
    "allow",
];

fn context_of(value: &Value) -> Option<TrustedContext> {
    let tenant = value.get("tenantId")?.as_str()?;
    let actor = value.get("actor")?;
    let roles: Vec<String> = actor["roles"]
        .as_array()?
        .iter()
        .filter_map(|role| role.as_str().map(str::to_owned))
        .collect();
    Some(TrustedContext::new(
        tenant,
        Actor::new(actor["id"].as_str()?, roles),
    ))
}

/// A turn's Server-Sent Events (keep-alive comments dropped).
fn parse_events(text: &str) -> Value {
    let events: Vec<Value> = text
        .split("\n\n")
        .filter(|frame| !frame.trim().is_empty() && !frame.starts_with(':'))
        .map(|frame| {
            let field = |name: &str| {
                frame
                    .lines()
                    .find_map(|line| line.strip_prefix(&format!("{name}: ")))
                    .unwrap_or_default()
                    .to_owned()
            };
            json!({
                "id": field("id").parse::<u64>().unwrap_or(0),
                "event": field("event"),
                "data": serde_json::from_str::<Value>(&field("data")).unwrap_or(Value::Null),
            })
        })
        .collect();
    Value::Array(events)
}

/// Waits until `count()` has not changed for 150 ms.
async fn settle(count: impl Fn() -> usize) {
    let mut last = usize::MAX;
    while last != count() {
        last = count();
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

/// Runs one case; the problems found (empty: it conforms).
pub(crate) async fn studio_problems(test: &Value) -> Vec<String> {
    let document = registrations(str_of(test, "registrations"));
    let plain = builder_for(&document).build().unwrap();
    let pins = json!({
        "catalog": plain.export_catalog().unwrap().digest,
        "contract": plain.export_contract().unwrap().digest,
    });
    let settings = &test["studio"];
    let plane = start_control_plane(test).await;
    let engine = match settings.get("engine") {
        Some(script) => Some(start_engine(script, pins).await),
        None => None,
    };
    let context = context_of(&test["context"]);
    let can_publish = settings["canPublish"].as_bool().unwrap_or(false);
    let can_draft = settings["canDraft"].as_bool().unwrap_or(true);
    let author = context.clone().map(|context| StudioAuthor {
        context,
        can_draft,
        can_publish,
    });
    let resolve_author = Arc::new(
        move |_: &http::Request<Bytes>| -> Result<Option<StudioAuthor>, HostError> {
            Ok(author.clone())
        },
    );
    let options = StudioOptions {
        allowed_origin: APP_ORIGIN.to_owned(),
        control_plane: StudioControlPlane {
            url: plane.url.clone(),
            broker_token: BROKER_TOKEN.to_owned(),
            ca_file: None,
        },
        resolve_author,
        authoring: engine.as_ref().map(|engine| StudioAuthoringOptions {
            engine: StudioEngine::new(engine.url.clone(), ENGINE_KEY_ID, ENGINE_SECRET),
            features: settings["features"].as_array().map(|features| {
                features
                    .iter()
                    .filter_map(|f| f.as_str().map(str::to_owned))
                    .collect()
            }),
            blank: settings["blank"].as_bool().unwrap_or(false),
        }),
        preview: settings["preview"].as_bool().unwrap_or(false),
    };
    let server = builder_for(&document)
        .allowed_origins([APP_ORIGIN])
        .studio(options)
        .build()
        .unwrap();
    let call = &test["call"];
    let body = match (call.get("text"), call.get("json")) {
        (Some(text), _) => Bytes::from(text.as_str().unwrap_or_default().to_owned()),
        (None, Some(json)) => Bytes::from(serde_json::to_vec(json).unwrap()),
        (None, None) => Bytes::new(),
    };
    let mut builder = http::Request::builder()
        .method(str_of(call, "method"))
        .uri(format!("{APP_ORIGIN}{}", str_of(call, "path")));
    for (name, value) in call["headers"].as_object().into_iter().flatten() {
        builder = builder.header(name.as_str(), value.as_str().unwrap_or_default());
    }
    let resolved = context.map(|context| Resolved::<Host> { context, host: () });
    let response = server.handle(builder.body(body).unwrap(), &resolved).await;
    let headers: serde_json::Map<String, Value> = RECORDED
        .iter()
        .filter_map(|name| {
            let value = response.headers().get(*name)?.to_str().ok()?;
            Some(((*name).to_owned(), json!(value)))
        })
        .collect();
    let text = String::from_utf8_lossy(response.body()).into_owned();
    let mut observed_response = json!({ "status": response.status().as_u16(), "headers": headers });
    if headers
        .get("content-type")
        .and_then(Value::as_str)
        .is_some_and(|t| t.starts_with("text/event-stream"))
    {
        observed_response["events"] = parse_events(&text);
    } else {
        observed_response["json"] = serde_json::from_str(&text).unwrap_or(Value::String(text));
    }
    let calls = || engine.as_ref().map_or(0, |engine| engine.calls().len());
    settle(|| plane.requests().len() + calls()).await;
    let observed = json!({
        "response": observed_response,
        "controlPlaneRequests": plane.requests(),
        "engineCalls": engine.as_ref().map(|engine| engine.calls()).unwrap_or_default(),
    });
    let mut problems = mismatches(&test["expect"], Some(&observed), &mut Bindings::new(), "");
    if plane.unexpected() > 0 {
        problems.push(format!(
            "{} unscripted control-plane request(s)",
            plane.unexpected()
        ));
    }
    if let Some(engine) = engine {
        problems.extend(engine.problems());
        engine.close();
    }
    plane.close();
    problems
}
