//! app_screenshot in the core (ACH-535): manager.ts appScreenshot. A PNG of the desktop app's main
//! window, or of the quick window while it shows, saved in the agent's home (screens/), never in a
//! project. Electron main takes it, asked over the core's own browser bridge as TypeScript asked
//! (`browser:request`, op `app_screenshot`); with no main there, it is refused as TypeScript refused.
//!
//! Opening a tab first changes what the user sees, and stays within what the agent may already see:
//! the SuperAgent anything; any other agent only its own tab, and only channels it is a member of.
//! The comms dispatch has already let in only the SuperAgent, reviewers and testers.

use super::comms::CommsTool;
use super::refs_tools::text;
use super::runtime::Runtime;
use crate::state::channels::Channels;
use crate::state::mailbox::MailError;
use crate::state::store::Store;
use crate::state::{js, jsjson};
use serde_json::{Map, Value};
use std::future::Future;
use std::pin::Pin;

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> {
    Err(MailError { status, message: message.into() })
}

/// appScreenshotInput: `{ window = 'main' | 'quick', agent?, channel? }`. None: not that.
fn parse(args: &Value) -> Option<(&'static str, Option<String>, Option<String>)> {
    let window = match args.get("window") {
        None => "main",
        Some(Value::String(w)) if w == "main" => "main",
        Some(Value::String(w)) if w == "quick" => "quick",
        Some(_) => return None,
    };
    let mut issues = Vec::new();
    let agent = text("agent", args.get("agent"), true, 1, 100, &mut issues);
    let channel = text("channel", args.get("channel"), true, 1, 100, &mut issues);
    issues.is_empty().then_some((window, agent, channel))
}

/// manager.ts teammateOrSelf: an agent by id or name (any case), the SuperAgent included.
fn agent_ref(store: &Store, reference: &str) -> Result<Value, MailError> {
    let key = js::trim(reference);
    let found = store.agent(key).or_else(|| store.agents().find(|a| js::string(jsjson::get(a, "name")).to_lowercase() == key.to_lowercase()));
    found.cloned().ok_or_else(|| MailError { status: 404, message: format!("No agent called {key}.") })
}

/// manager.ts channelByRef: a channel by id, or by name with or without its `#`, any case.
fn channel_ref(store: &Store, reference: &str) -> Result<Value, MailError> {
    let id = js::trim(reference);
    let key = id.strip_prefix('#').unwrap_or(id).to_lowercase();
    let found = store.channels().find(|c| js::string(jsjson::get(c, "id")) == id || js::string(jsjson::get(c, "name")) == key);
    found.cloned().ok_or_else(|| MailError { status: 404, message: format!("No channel called {reference}.") })
}

/// `new Date().toISOString().replace(/[:.]/g, '-')`.
fn stamp() -> String {
    chrono::Utc::now().format("%Y-%m-%dT%H-%M-%S-%3fZ").to_string()
}

async fn app_screenshot(core: &Runtime, caller: &Value, args: &Value) -> Result<Value, MailError> {
    let Some((window, agent, channel)) = parse(args) else { return fail(400, "Choose window main or quick, and optionally an agent or channel to open first.") };
    if !core.browser.available() {
        return fail(409, "app_screenshot works only in the PodCode desktop app; this PodCode runs in a browser.");
    }
    let is_super = js::is(caller, "role", "super");
    let id = js::string(jsjson::get(caller, "id"));
    let (open_agent, open_channel) = {
        let store = core.store.lock().await;
        let open_agent = match agent {
            Some(reference) => {
                let target = js::string(jsjson::get(&agent_ref(&store, &reference)?, "id"));
                // Only the SuperAgent reads other agents' transcripts (read_transcript), so only it opens their tabs.
                if !is_super && target != id {
                    return fail(403, "You can open only your own tab; other agents' transcripts are for the SuperAgent.");
                }
                Some(target)
            }
            None => None,
        };
        let open_channel = match channel {
            Some(reference) => {
                let found = channel_ref(&store, &reference)?;
                let channel_id = js::string(jsjson::get(&found, "id"));
                if !is_super && !Channels::is_member(&store, &channel_id, &id) {
                    return fail(403, format!("You are not a member of #{}, so you cannot open it.", js::string(jsjson::get(&found, "name"))));
                }
                Some(channel_id)
            }
            None => None,
        };
        (open_agent, open_channel)
    };
    let dir = match super::lifecycle::homes(core).path(&id) {
        Ok(home) => home.join("screens"),
        Err(e) => return fail(e.status, e.message),
    };
    if let Err(e) = std::fs::create_dir_all(&dir) {
        return fail(500, e.to_string());
    }
    let mut input = Map::new();
    input.insert("path".into(), dir.join(format!("{}-{window}.png", stamp())).to_string_lossy().into_owned().into());
    input.insert("window".into(), window.into());
    if let Some(agent) = open_agent {
        input.insert("openAgent".into(), agent.into());
    }
    if let Some(channel) = open_channel {
        input.insert("openChannel".into(), channel.into());
    }
    core.browser.request(&id, "app_screenshot", Value::Object(input)).await.or_else(|message| fail(409, message))
}

/// app_screenshot, as the comms dispatch calls it.
pub struct AppScreenshotTool;

impl CommsTool for AppScreenshotTool {
    fn call<'a>(&'a self, core: &'a Runtime, caller: &'a Value, args: &'a Value) -> Pin<Box<dyn Future<Output = Result<Value, MailError>> + Send + 'a>> {
        Box::pin(app_screenshot(core, caller, args))
    }
}
