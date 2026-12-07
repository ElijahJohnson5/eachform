//! The events of Studio turns running in this host (E3-b), as Server-Sent Events: the TS relay's
//! `studio-turn-stream.ts`. A turn runs independently of the request that started it; a browser
//! whose connection dropped reattaches (replayed from the start or after `Last-Event-ID`) while
//! this host still has the events. Only the tenant and actor that started a turn, in its
//! conversation, find it here.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};

use bytes::Bytes;
use serde_json::{Map, Value};
use tokio::sync::mpsc::{UnboundedSender, unbounded_channel};

use super::reply::{Reply, event_stream};
use crate::cancel::Cancellation;
use crate::effects::Clock;

/// Turns one host streams at once.
const MAX_STREAMS: usize = 256;
/// How long an ended turn's events stay for a browser that reattaches.
const KEEP_ENDED_MS: u64 = 60_000;
/// A comment line keeps proxies from closing a quiet stream.
const KEEP_ALIVE_MS: u64 = 15_000;
const OUTCOMES: [&str; 4] = ["saved", "question", "unsupported", "error"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Owner {
    pub(crate) tenant: String,
    pub(crate) actor: String,
    pub(crate) conversation: String,
}

#[derive(Debug, Clone)]
pub(crate) struct TurnEvent {
    pub(crate) id: u64,
    pub(crate) name: &'static str,
    pub(crate) data: Map<String, Value>,
}

fn frame(event: &TurnEvent) -> Bytes {
    let data = serde_json::to_string(&event.data).unwrap_or_default();
    Bytes::from(format!(
        "id: {}\nevent: {}\ndata: {data}\n\n",
        event.id, event.name
    ))
}

#[derive(Debug, Default)]
struct State {
    events: Vec<TurnEvent>,
    finished: bool,
    listeners: Vec<UnboundedSender<Bytes>>,
}

type Entries = Mutex<HashMap<String, Arc<TurnStream>>>;

/// One running (or recently ended) turn.
pub(crate) struct TurnStream {
    pub(crate) turn_id: String,
    pub(crate) owner: Owner,
    /// Stops the model turn. Saving is not aborted: the control plane refuses it.
    pub(crate) abort: Cancellation,
    ended: Cancellation,
    state: Mutex<State>,
    registry: Weak<Entries>,
    clock: Arc<dyn Clock>,
}

impl std::fmt::Debug for TurnStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TurnStream")
            .field("turn_id", &self.turn_id)
            .finish_non_exhaustive()
    }
}

impl TurnStream {
    fn with_state<T>(&self, work: impl FnOnce(&mut State) -> T) -> Option<T> {
        self.state.lock().ok().map(|mut state| work(&mut state))
    }

    /// Records an event and sends it to every attached browser; an outcome ends the turn.
    pub(crate) fn emit(self: &Arc<Self>, name: &'static str, data: Map<String, Value>) {
        let outcome = OUTCOMES.contains(&name);
        let sent = self.with_state(|state| {
            if state.finished {
                return false;
            }
            if name == "ops" {
                // Only the latest provisional preview is kept for a reattaching browser.
                for event in &mut state.events {
                    if event.name == "ops" {
                        event.data.remove("preview");
                    }
                }
            }
            let event = TurnEvent {
                id: state.events.len() as u64 + 1,
                name,
                data,
            };
            let bytes = frame(&event);
            state
                .listeners
                .retain(|listener| listener.send(bytes.clone()).is_ok());
            state.events.push(event);
            true
        });
        if sent == Some(true) && outcome {
            self.end();
        }
    }

    /// Ends the stream: attached browsers' streams close; the events stay a minute.
    pub(crate) fn end(self: &Arc<Self>) {
        let first = self.with_state(|state| {
            let first = !state.finished;
            state.finished = true;
            state.listeners.clear();
            first
        });
        if first != Some(true) {
            return;
        }
        self.ended.cancel();
        let clock = Arc::clone(&self.clock);
        let registry = self.registry.clone();
        let this = Arc::downgrade(self);
        tokio::spawn(async move {
            clock.sleep_until(clock.deadline_ms() + KEEP_ENDED_MS).await;
            if let (Some(entries), Some(this)) = (registry.upgrade(), this.upgrade())
                && let Ok(mut entries) = entries.lock()
                && entries
                    .get(&this.turn_id)
                    .is_some_and(|found| Arc::ptr_eq(found, &this))
            {
                entries.remove(&this.turn_id);
            }
        });
    }

    pub(crate) fn done(&self) -> bool {
        self.with_state(|state| state.finished).unwrap_or(true)
    }

    /// Resolves once the turn has ended.
    pub(crate) async fn ended(&self) {
        self.ended.cancelled().await;
    }

    /// The outcome event, once there is one.
    pub(crate) fn outcome(&self) -> Option<TurnEvent> {
        self.with_state(|state| {
            state
                .events
                .iter()
                .rev()
                .find(|event| OUTCOMES.contains(&event.name))
                .cloned()
        })
        .flatten()
    }

    /// The latest provisional preview (the last `ops` event's).
    fn latest_preview(&self) -> Option<Value> {
        self.with_state(|state| {
            state
                .events
                .iter()
                .rev()
                .find(|event| event.name == "ops" && event.data.contains_key("preview"))
                .and_then(|event| event.data.get("preview").cloned())
        })
        .flatten()
        .filter(Value::is_object)
    }
}

/// The turns of one relay.
pub(crate) struct TurnStreams {
    entries: Arc<Entries>,
    clock: Arc<dyn Clock>,
}

impl std::fmt::Debug for TurnStreams {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TurnStreams").finish_non_exhaustive()
    }
}

impl TurnStreams {
    pub(crate) fn new(clock: Arc<dyn Clock>) -> Self {
        Self {
            entries: Arc::new(Mutex::new(HashMap::new())),
            clock,
        }
    }

    /// A new turn's stream; `None` when this host runs too many or this one already.
    pub(crate) fn open(&self, turn_id: &str, owner: Owner) -> Option<Arc<TurnStream>> {
        let mut entries = self.entries.lock().ok()?;
        if entries.contains_key(turn_id) || entries.len() >= MAX_STREAMS {
            return None;
        }
        let stream = Arc::new(TurnStream {
            turn_id: turn_id.to_owned(),
            owner,
            abort: Cancellation::new(),
            ended: Cancellation::new(),
            state: Mutex::new(State::default()),
            registry: Arc::downgrade(&self.entries),
            clock: Arc::clone(&self.clock),
        });
        entries.insert(turn_id.to_owned(), Arc::clone(&stream));
        Some(stream)
    }

    /// The owner's running (or recently ended) turn.
    pub(crate) fn find(&self, turn_id: &str, owner: &Owner) -> Option<Arc<TurnStream>> {
        let entries = self.entries.lock().ok()?;
        entries
            .get(turn_id)
            .filter(|stream| stream.owner == *owner)
            .cloned()
    }

    /// The owner's turn's latest provisional preview.
    pub(crate) fn latest_preview(&self, turn_id: &str, owner: &Owner) -> Option<Value> {
        self.find(turn_id, owner)?.latest_preview()
    }

    /// The turn's events as SSE, after event `after` (0: all).
    pub(crate) fn response(&self, stream: &Arc<TurnStream>, after: u64) -> Reply {
        let (sender, receiver) = unbounded_channel();
        let attached = stream.with_state(|state| {
            for event in state.events.iter().filter(|event| event.id > after) {
                let _ignored = sender.send(frame(event));
            }
            if state.finished {
                return None;
            }
            let weak = sender.downgrade();
            state.listeners.push(sender);
            Some(weak)
        });
        if let Some(Some(weak)) = attached {
            let clock = Arc::clone(&self.clock);
            tokio::spawn(async move {
                loop {
                    clock.sleep_until(clock.deadline_ms() + KEEP_ALIVE_MS).await;
                    let Some(sender) = weak.upgrade() else { break };
                    if sender
                        .send(Bytes::from_static(b": keep-alive\n\n"))
                        .is_err()
                    {
                        break;
                    }
                }
            });
        }
        event_stream(receiver)
    }
}
