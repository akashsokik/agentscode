//! All event envelopes from shared/types.ts (26 in this revision). Transport-free fan-out mirrors
//! Hub: a remote projection sees the original event, local windows can receive an alternate event.
use serde_json::{Map, Value};

pub const SHAPES: &[(&str, &[&str])] = &[
    ("snapshot", &["data"]),
    ("build", &["id"]),
    ("agent", &["agent"]),
    ("agentRemoved", &["id"]),
    ("memory", &["agentId", "entries"]),
    ("dream", &["agentId", "dream"]),
    ("soulProposal", &["agentId", "proposal"]),
    ("profile", &["profile"]),
    ("super", &["super"]),
    ("superPatch", &["from", "to", "patch"]),
    ("project", &["project"]),
    ("projectRemoved", &["id"]),
    ("entry", &["entry"]),
    ("refs", &[]),
    ("message", &["message"]),
    ("conversation", &["conversation"]),
    ("channel", &["channel"]),
    ("channelRemoved", &["id"]),
    ("post", &["post"]),
    ("approval", &["approval"]),
    ("approvalResolved", &["id", "agentId"]),
    ("settings", &["settings"]),
    ("models", &["models"]),
    ("terminals", &["terminals"]),
    ("browserTabs", &["tabs"]),
    ("machines", &["machines"]),
];

#[derive(Debug, Clone, PartialEq)]
pub struct ServerEvent(Value);
impl ServerEvent {
    /// Preserve nested and unknown fields, absent optional fields and explicit nulls verbatim; a
    /// field set to undefined is left out, as JSON.stringify leaves it.
    pub fn parse(value: Value) -> Result<Self, String> {
        let object = value.as_object().ok_or("event must be an object")?;
        let kind = object
            .get("type")
            .and_then(Value::as_str)
            .ok_or("event type must be a string")?;
        let (_, required) = SHAPES
            .iter()
            .find(|(name, _)| *name == kind)
            .ok_or_else(|| format!("unknown event type: {kind}"))?;
        if let Some(missing) = required.iter().find(|field| !object.contains_key(**field)) {
            return Err(format!("{kind} requires {missing}"));
        }
        // A Store record may hold JavaScript's undefined as the core's marker (js::UNDEFINED); an
        // event is what JSON.stringify would send, so it never carries one (ACH-550).
        let mut value = value;
        crate::js::strip_undefined(&mut value);
        Ok(Self(value))
    }
    pub fn new(kind: &str, fields: Map<String, Value>) -> Result<Self, String> {
        let mut object = Map::new();
        object.insert("type".into(), Value::String(kind.into()));
        object.extend(fields.into_iter().filter(|(key, _)| key != "type"));
        Self::parse(Value::Object(object))
    }
    pub fn value(&self) -> &Value {
        &self.0
    }
    pub fn into_value(self) -> Value {
        self.0
    }
    pub fn json(&self) -> String {
        serde_json::to_string(&self.0).expect("JSON event")
    }
}
#[derive(Debug, Clone, Copy)]
pub enum Audience {
    All,
    Local,
    Remote,
}
pub trait EventSink {
    fn emit(&mut self, event: ServerEvent);
}
impl EventSink for Vec<ServerEvent> {
    fn emit(&mut self, event: ServerEvent) {
        self.push(event);
    }
}
pub type RemoteView = Box<dyn Fn(&ServerEvent) -> Option<Value> + Send + Sync>;
struct Client {
    open: bool,
    view: Option<RemoteView>,
}
#[derive(Default)]
pub struct Hub {
    clients: indexmap::IndexMap<String, Client>,
}
impl Hub {
    pub fn add(&mut self, id: String, open: bool, view: Option<RemoteView>) {
        self.clients.insert(id, Client { open, view });
    }
    pub fn set_open(&mut self, id: &str, open: bool) {
        if let Some(client) = self.clients.get_mut(id) {
            client.open = open;
        }
    }
    pub fn remove(&mut self, id: &str) {
        self.clients.shift_remove(id);
    }
    /// The connection host sends these frames in order; close/error removes the client there.
    pub fn broadcast(
        &self,
        event: &ServerEvent,
        for_local: Option<&ServerEvent>,
        audience: Audience,
    ) -> Vec<(String, String)> {
        if self.clients.is_empty() { return Vec::new(); }
        let payload = event.json();
        let local = for_local
            .map(ServerEvent::json)
            .unwrap_or_else(|| payload.clone());
        self.clients
            .iter()
            .filter_map(|(id, client)| {
                if !client.open {
                    return None;
                }
                match (&client.view, audience) {
                    (None, Audience::Remote) | (Some(_), Audience::Local) => None,
                    (None, _) => Some((id.clone(), local.clone())),
                    (Some(view), _) => view(event).filter(|v| !v.is_null()).map(|value| {
                        (
                            id.clone(),
                            crate::js::answer_json(&value),
                        )
                    }),
                }
            })
            .collect()
    }
    /// Direct sends deliberately do not apply the remote projection, matching Hub.send.
    pub fn send(&self, id: &str, event: &ServerEvent) -> Option<String> {
        self.clients
            .get(id)
            .filter(|c| c.open)
            .map(|_| event.json())
    }
}
