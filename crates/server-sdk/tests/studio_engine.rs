//! End to end: the Rust Studio relay drives a real `eachform authoring serve` (the scripted model
//! adapter) from a blank conversation to a saved draft, streamed, against a fake control plane.
//!
//! The engine is started from this repository's CLI source with the host's own exported contract
//! and catalog, so the test also proves the two SDKs agree on their digests (the relay refuses an
//! engine pinned to anything else). Skipped, and says so, when `node` is not on `PATH`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::panic,
    clippy::print_stdout
)]

use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use bytes::Bytes;
use eachform_server::{
    Actor, Authorization, BoxFuture, CatalogOptions, EachformServer, HostError, PageCall,
    PageSurfaceOptions, Resolved, ResourceCall, ResourceHandler, ResourceOptions, StudioAuthor,
    StudioAuthoringOptions, StudioControlPlane, StudioEngine, StudioOptions, TrustedContext,
};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const ORIGIN: &str = "https://app.example.test";
const BROKER_TOKEN: &str = "broker-token-e2e";
const KEY_ID: &str = "relay-1";
const SECRET: &str = "5a1f0c9e8d7b6a5948372615a4b3c2d1e0f9a8b7c6d5e4f30112233445566778";
const CONVERSATION: &str = "01980000-0000-7000-8000-0000000000e2";
const TURN: &str = "01980000-0000-4000-8000-0000000000e2";

/// What the host's adapter knows of the caller beyond the request (its organization), as a
/// request extension: the author resolver reads it, for a turn's background calls too.
#[derive(Clone)]
struct Organization(&'static str);

fn repo() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

struct Jobs;

impl ResourceHandler<()> for Jobs {
    fn authorize<'a>(
        &'a self,
        _call: &'a ResourceCall<'a, ()>,
    ) -> BoxFuture<'a, Result<Authorization, HostError>> {
        Box::pin(async { Ok(Authorization::Allow) })
    }

    fn resolve<'a>(
        &'a self,
        _call: &'a ResourceCall<'a, ()>,
    ) -> BoxFuture<'a, Result<Option<Value>, HostError>> {
        Box::pin(async {
            Ok(Some(
                json!({ "items": [{ "id": "job_1", "title": "Boiler" }] }),
            ))
        })
    }
}

/// A small host: one authorable list resource and a page surface admins author pages on.
fn host() -> eachform_server::EachformServerBuilder<()> {
    let job = json!({
        "type": "object", "additionalProperties": false, "required": ["id", "title"],
        "properties": {
            "id": { "type": "string", "maxLength": 64 },
            "title": { "type": "string", "maxLength": 200 }
        }
    });
    let output = json!({
        "type": "object", "additionalProperties": false, "required": ["items"],
        "properties": { "items": { "type": "array", "maxItems": 100, "items": job } }
    });
    let empty = json!({ "type": "object", "additionalProperties": false, "properties": {} });
    let mut jobs = ResourceOptions::new(
        "1.0.0",
        "The tenant's open jobs.",
        empty.clone(),
        output,
        Jobs,
    );
    jobs.permissions = vec!["jobs.read".to_owned()];
    jobs.catalog = Some(CatalogOptions {
        authorable: Some(true),
        meaning: Some("Open jobs, newest first.".to_owned()),
        ..CatalogOptions::default()
    });
    EachformServer::<()>::builder("jobsapp", "test")
        .permission("jobs.read", "Read jobs")
        .role("admin", "Runs the company account")
        .resource("jobs.list", jobs)
        .page_surface(
            "custom.page",
            PageSurfaceOptions {
                version: "1.0.0".to_owned(),
                description: "A feature page under /custom/<slug>.".to_owned(),
                context: empty,
                permissions: vec!["jobs.read".to_owned()],
                resources: vec!["jobs.list".to_owned()],
                actions: Vec::new(),
                records: None,
                record_context: None,
                access_classes: Vec::new(),
                navigation: None,
                catalog: Some(CatalogOptions {
                    authorable: Some(true),
                    roles: Some(vec!["admin".to_owned()]),
                    ..CatalogOptions::default()
                }),
                authorize: Some(Arc::new(|_: &PageCall<'_, ()>| Ok(Authorization::Allow))),
            },
        )
}

/// The scripted model: one turn that drafts a Jobs board page from nothing.
const SCRIPT: &str = r#"{ "script": 1, "steps": [ { "when": { "includes": ["jobs board"] }, "reply": {
  "kind": "plan", "message": "Drafted a Jobs board page listing your open jobs.",
  "notes": ["New feature: a jobs board"],
  "patch": [
    { "op": "replace", "path": "/feature/version", "value": "1.0.0" },
    { "op": "replace", "path": "/feature/description", "value": "A page listing the open jobs." },
    { "op": "replace", "path": "/permissions", "value": ["jobs.read"] },
    { "op": "replace", "path": "/pages", "value": { "jobs-board": {
      "surface": "custom.page", "slug": "jobs-board", "title": "Jobs board",
      "audience": { "roles": ["admin"] },
      "view": { "kind": "list", "source": { "resource": "jobs.list", "input": {} },
        "items": "items", "fields": [ { "label": "Job", "value": { "field": "title" } } ] } } } }
  ] } } ] }"#;

/// `eachform authoring serve`, killed when dropped.
struct EngineProcess(Child);

impl Drop for EngineProcess {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start_engine(dir: &std::path::Path, catalog: &str, contract: &str) -> (EngineProcess, String) {
    let write = |name: &str, text: &str| {
        let path = dir.join(name);
        std::fs::write(&path, text).unwrap();
        path
    };
    let (catalog, contract) = (
        write("catalog.json", catalog),
        write("contract.json", contract),
    );
    let script = write("script.json", SCRIPT);
    let mut child = Command::new("node")
        .current_dir(dir)
        .arg("--conditions=@eachform/source")
        .arg(repo().join("packages/cli/src/bin.ts"))
        .args(["authoring", "serve", "--catalog"])
        .arg(&catalog)
        .arg("--contract")
        .arg(&contract)
        .env("EACHFORM_AUTHORING_KEYS", format!("{KEY_ID}:{SECRET}"))
        .env("EACHFORM_AUTHORING_LISTEN", "127.0.0.1:0")
        .env("EACHFORM_AUTHORING_MODEL", "scripted")
        .env("EACHFORM_AUTHORING_SCRIPT", &script)
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let stdout = child.stdout.take().unwrap();
    let engine = EngineProcess(child);
    let (sender, receiver) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            if let Some(url) = line.split("listening on ").nth(1) {
                let _ = sender.send(url.trim().to_owned());
            }
        }
    });
    let url = receiver
        .recv_timeout(Duration::from_secs(60))
        .expect("the engine process did not start");
    (engine, url)
}

/// The fake control plane: sessions, a blank conversation, the lease and the CAS save.
#[derive(Default)]
struct Plane {
    conversation: Option<Value>,
    requests: Vec<(String, String, Value)>,
    tokens: usize,
}

fn append_turns(conversation: &mut Value, save: &Value) {
    let version = conversation["version"].as_u64().unwrap_or(0) + 1;
    let turns = conversation["turns"].as_array_mut().unwrap();
    let seq = turns.len() as u64;
    turns.push(
        json!({ "seq": seq + 1, "author": "admin", "kind": "message",
        "body": save["message"], "version": version, "turnId": save["turnId"] }),
    );
    turns.push(
        json!({ "seq": seq + 2, "author": "studio", "kind": save["reply"]["kind"],
        "body": save["reply"]["body"], "version": version, "turnId": save["turnId"] }),
    );
    let mut draft: Map<String, Value> = save["draft"].as_object().cloned().unwrap_or_default();
    draft.insert("version".to_owned(), json!(version));
    conversation["draft"] = Value::Object(draft);
    conversation["version"] = json!(version);
    conversation["state"] = save["state"].clone();
    conversation["authorTurns"] = json!(conversation["authorTurns"].as_u64().unwrap_or(0) + 1);
}

fn answer(plane: &Mutex<Plane>, method: &str, path: &str, body: &Value) -> (u16, Value) {
    let mut plane = plane.lock().unwrap();
    plane
        .requests
        .push((method.to_owned(), path.to_owned(), body.clone()));
    let conversation = format!("conversations/{CONVERSATION}");
    match (method, path) {
        ("POST", "sessions") => {
            plane.tokens += 1;
            (
                201,
                json!({ "token": format!("session-{}", plane.tokens), "expiresIn": 60 }),
            )
        }
        ("POST", "conversations") => {
            let created = json!({
                "id": CONVERSATION, "tenant": "tenant-a", "feature": "jobs-board", "version": 0,
                "state": "open", "start": "blank", "name": body["name"], "owner": "tenant",
                "fixtures": null, "base": null, "installed": null,
                "pins": { "catalog": body["catalogDigest"], "contract": body["contractDigest"] },
                "authorTurns": 0, "maxAuthorTurns": 20, "turns": [], "draft": null
            });
            plane.conversation = Some(created.clone());
            (201, created)
        }
        ("GET", p) if p == conversation => (200, plane.conversation.clone().unwrap_or_default()),
        ("POST", p) if p == format!("{conversation}/turns/{TURN}/lease") => {
            (200, json!({ "turnId": TURN, "status": "running" }))
        }
        ("POST", p) if p == format!("{conversation}/turns") => {
            let Some(current) = plane.conversation.as_mut() else {
                return (404, json!({ "code": "not_found" }));
            };
            if current["version"] != body["expectedVersion"] {
                return (409, json!({ "code": "stale_draft" }));
            }
            append_turns(current, body);
            (201, current.clone())
        }
        _ => (404, json!({ "code": "not_found" })),
    }
}

async fn serve_plane(mut stream: TcpStream, plane: Arc<Mutex<Plane>>) {
    let mut buffer = Vec::new();
    let mut chunk = [0_u8; 8192];
    let head_end = loop {
        if let Some(at) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
            break at;
        }
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return,
            Ok(read) => buffer.extend_from_slice(&chunk[..read]),
        }
    };
    let head = String::from_utf8_lossy(&buffer[..head_end]).into_owned();
    let mut start = head.split("\r\n").next().unwrap_or_default().split(' ');
    let (method, target) = (
        start.next().unwrap_or_default(),
        start.next().unwrap_or_default(),
    );
    let length: usize = head
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.trim().parse().ok())
        .unwrap_or(0);
    let mut body = buffer[head_end + 4..].to_vec();
    while body.len() < length {
        match stream.read(&mut chunk).await {
            Ok(0) | Err(_) => return,
            Ok(read) => body.extend_from_slice(&chunk[..read]),
        }
    }
    let path = target.strip_prefix("/api/v1/studio/").unwrap_or(target);
    let json = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let (status, answer) = answer(&plane, method, path, &json);
    let bytes = serde_json::to_vec(&answer).unwrap_or_default();
    let head = format!(
        "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
        bytes.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(&bytes).await;
    let _ = stream.shutdown().await;
}

async fn start_plane(plane: Arc<Mutex<Plane>>) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        while let Ok((stream, _)) = listener.accept().await {
            tokio::spawn(serve_plane(stream, Arc::clone(&plane)));
        }
    });
    url
}

fn request(path: &str, body: &Value) -> http::Request<Bytes> {
    http::Request::builder()
        .method("POST")
        .uri(format!("{ORIGIN}/api/eachform/studio/{path}"))
        .header("origin", ORIGIN)
        .header("sec-fetch-site", "same-origin")
        .header("x-eachform-request", "1")
        .header("content-type", "application/json")
        .header("accept", "text/event-stream")
        .extension(Organization("tenant-a"))
        .body(Bytes::from(serde_json::to_vec(body).unwrap()))
        .unwrap()
}

/// The events of a turn's stream, as `(event, data)`.
fn events(text: &str) -> Vec<(String, Value)> {
    text.split("\n\n")
        .filter(|frame| !frame.trim().is_empty() && !frame.starts_with(':'))
        .map(|frame| {
            let field = |name: &str| {
                frame
                    .lines()
                    .find_map(|line| line.strip_prefix(&format!("{name}: ")))
                    .unwrap_or_default()
                    .to_owned()
            };
            let data = serde_json::from_str(&field("data")).unwrap_or(Value::Null);
            (field("event"), data)
        })
        .collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_blank_feature_is_drafted_through_the_engine_process() {
    if Command::new("node").arg("--version").output().is_err() {
        println!("skipped: node is not on PATH");
        return;
    }
    let plain = host().build().unwrap();
    let (catalog, contract) = (
        plain.export_catalog().unwrap(),
        plain.export_contract().unwrap(),
    );
    let dir = std::env::temp_dir().join(format!("eachform-studio-e2e-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let (_engine, engine_url) =
        start_engine(&dir, &catalog.canonical_json, &contract.canonical_json);

    let plane = Arc::new(Mutex::new(Plane::default()));
    let plane_url = start_plane(Arc::clone(&plane)).await;
    let context = TrustedContext::new("tenant-a", Actor::new("admin_1", vec!["admin".to_owned()]));
    let author = StudioAuthor {
        context: context.clone(),
        can_draft: true,
        can_publish: true,
    };
    let server = host()
        .allowed_origins([ORIGIN])
        .studio(StudioOptions {
            allowed_origin: ORIGIN.to_owned(),
            control_plane: StudioControlPlane {
                url: plane_url,
                broker_token: BROKER_TOKEN.to_owned(),
                ca_file: None,
            },
            resolve_author: Arc::new(move |request: &http::Request<Bytes>| {
                let organization = request.extensions().get::<Organization>();
                Ok::<_, HostError>(
                    organization
                        .filter(|organization| organization.0 == author.context.tenant_id)
                        .map(|_| author.clone()),
                )
            }),
            authoring: Some(StudioAuthoringOptions {
                engine: StudioEngine::new(engine_url, KEY_ID, SECRET),
                features: None,
                blank: true,
            }),
            preview: false,
        })
        .build()
        .unwrap();
    let resolved = Some(Resolved { context, host: () });

    // A new feature from blank: the control plane creates it pinned to the engine's digests.
    let started = server
        .handle(
            request(
                "authoring/conversations",
                &json!({ "start": "blank", "name": "Jobs board" }),
            ),
            &resolved,
        )
        .await;
    let view: Value = serde_json::from_slice(started.body()).unwrap();
    assert_eq!(started.status(), 201, "start: {view}");
    assert_eq!(
        view["draft"],
        Value::Null,
        "a blank feature has no draft: {view}"
    );
    let pins = plane.lock().unwrap().conversation.clone().unwrap()["pins"].clone();
    assert_eq!(
        pins,
        json!({ "catalog": catalog.digest, "contract": contract.digest })
    );

    // The turn, streamed: each event arrives as its own chunk while the turn runs.
    let response = server
        .handle_streaming(
            request(
                &format!("authoring/conversations/{CONVERSATION}/turns"),
                &json!({ "message": "Make a jobs board", "expectedVersion": 0, "turnId": TURN }),
            ),
            &resolved,
        )
        .await;
    assert_eq!(response.status(), 200);
    assert_eq!(
        response.headers()["content-type"],
        "text/event-stream; charset=utf-8"
    );
    let mut body = response.into_body();
    let (mut text, mut chunks) = (String::new(), 0);
    while let Some(chunk) = tokio::time::timeout(Duration::from_secs(60), body.next_chunk())
        .await
        .expect("the turn did not finish in 60 s")
    {
        chunks += 1;
        text.push_str(&String::from_utf8_lossy(&chunk));
    }
    let events = events(&text);
    let kinds: Vec<&str> = events.iter().map(|(event, _)| event.as_str()).collect();
    assert!(
        chunks >= events.len(),
        "events were not streamed one by one: {text}"
    );
    assert_eq!(kinds.first(), Some(&"status"), "{text}");
    assert!(
        kinds.contains(&"ops"),
        "the engine's provisional ops: {text}"
    );
    assert_eq!(kinds.last(), Some(&"saved"), "{text}");
    let saved = &events.last().unwrap().1;
    assert_eq!(saved["turnId"], TURN);
    let pages = &saved["view"]["draft"]["preview"]["pages"];
    assert_eq!(pages[0]["id"], "jobs-board", "{saved}");

    // The relay leased the turn and committed the engine's draft with a compare-and-set.
    let requests = plane.lock().unwrap().requests.clone();
    let paths: Vec<String> = requests
        .iter()
        .filter(|(_, path, _)| path != "sessions")
        .map(|(method, path, _)| format!("{method} {path}"))
        .collect();
    assert_eq!(
        paths,
        [
            "POST conversations".to_owned(),
            format!("GET conversations/{CONVERSATION}"),
            format!("POST conversations/{CONVERSATION}/turns/{TURN}/lease"),
            format!("POST conversations/{CONVERSATION}/turns"),
        ]
    );
    let save = &requests.last().unwrap().2;
    assert_eq!(save["expectedVersion"], 0);
    assert_eq!(save["baseArtifactDigest"], Value::Null);
    assert_eq!(save["state"], "previewing");
    assert_eq!(save["turnId"], TURN);
    assert!(
        save["draft"]["plan"]["pages"]["jobs-board"].is_object(),
        "{save}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}
