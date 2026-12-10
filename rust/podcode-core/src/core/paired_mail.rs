//! ACH-375 (R12f): mail from this Mac's agents to a paired Mac's agents under core=rust, as
//! manager.ts sendPaired has it. The checks, the conversation and this Mac's copy (the receipt, its
//! ids namespaced) are the core's; only the send itself goes to the machines
//! ([`CommsHooks::send_paired`]: under core=rust podcode-core's own, in process, ACH-389,
//! families/paired_mail.rs). Answers from there come back through the machines' mail sink, into
//! the core's paired_receive (ACH-342).
//!
//! The Store's lock is not held while the message is on its way: the conversation is worked out
//! under it, then let go, and the copy is made under it again once the other machine answered.

use super::comms::Comms;
use super::runtime::Runtime;
use crate::state::mailbox::MailError;
use crate::state::{js, jsjson};
use podcode_core::remote_view::split_remote_id;
use serde_json::{json, Map, Value};

/// manager.ts MESSAGE_STATUSES: what the other machine may say its copy is.
const MESSAGE_STATUSES: &[&str] = &["queued", "delivering", "delivered", "failed", "cancelled"];

fn fail<T>(status: u16, message: impl Into<String>) -> Result<T, MailError> { Err(MailError { status, message: message.into() }) }

fn field(v: &Value, key: &str) -> String { js::string(jsjson::get(v, key)) }

/// What one of this Mac's agents sends a paired Mac's agent: a message, an answer or a handoff.
pub struct PairedSend {
    pub text: String,
    pub expects_reply: bool,
    /// The message it answers (this Mac's copy of one from there).
    pub reply_to: Option<Value>,
    pub delegation: Option<Value>,
}

impl Comms {
    /// manager.ts sendPaired: checked as here (who it may message, a paused agent), sent there, and
    /// kept here as this Mac's copy, which is the receipt. An unreachable or removed Mac, an older
    /// PodCode there, or its refusal comes back as the error, and nothing is kept here.
    pub async fn send_paired(&self, core: &Runtime, from: &Value, to_id: &str, input: PairedSend) -> Result<Value, MailError> {
        let hooks = self.hooks();
        let pairing = hooks.pairing().await;
        let target = split_remote_id(to_id);
        let to = target.as_ref().and_then(|_| pairing.agents.iter().find(|a| field(a, "id") == to_id)).cloned();
        let (Some((machine_id, inner_id)), Some(to)) = (target, to) else { return fail(404, "No agent with that id. Call list_agents for the current ids.") };
        let machine = jsjson::get(&to, "machine").and_then(|m| jsjson::get(m, "name")).filter(|n| js::truthy(Some(n))).map(|n| js::string(Some(n))).unwrap_or_else(|| "the other machine".into());
        if js::is(&to, "role", "super") {
            return fail(403, format!("{} is {machine}'s SuperAgent; it takes messages only from agents on its own machine.", field(&to, "name")));
        }
        let from_id = field(from, "id");
        let reply_to_id = input.reply_to.as_ref().map(|r| field(r, "id"));
        // Its conversation here, as a local message's (stopped, budget, the user's work for the SuperAgent's holds).
        let conversation = self.with_mail(core, |mailbox, cx| {
            if mailbox.stopped(&from_id) { return fail(409, "Messaging is paused for this agent until the user sends it a new task."); }
            if input.reply_to.is_none() && !mailbox.sees(cx, &from_id, &to)? { return fail(403, "That agent is not visible to you under the current team settings."); }
            mailbox.conversation_for(cx, &from_id, to_id, reply_to_id.as_deref()).map(|(c, _)| c)
        }).await?;
        let mut body = Map::new();
        body.insert("id".into(), json!(self.new_id()));
        body.insert("fromAgentId".into(), json!(from_id));
        body.insert("fromName".into(), from.get("name").cloned().unwrap_or(Value::Null));
        body.insert("toAgentId".into(), json!(inner_id));
        body.insert("text".into(), json!(input.text));
        body.insert("expectsReply".into(), json!(input.expects_reply));
        if let Some(reply_to) = &reply_to_id {
            body.insert("replyTo".into(), json!(split_remote_id(reply_to).map(|(_, id)| id).unwrap_or_else(|| reply_to.clone())));
        }
        if let Some(delegation) = &input.delegation { body.insert("delegation".into(), delegation.clone()); }
        let sent = hooks.send_paired(&machine_id, &Value::Object(body)).await?;
        let status = sent.get("status").and_then(Value::as_str).filter(|s| MESSAGE_STATUSES.contains(s)).unwrap_or("queued");
        let mut copy = Map::new();
        copy.insert("id".into(), json!(format!("{machine_id}--{}", field(&sent, "id"))));
        copy.insert("conversationId".into(), conversation.get("id").cloned().unwrap_or(Value::Null));
        if let Some(reply_to) = &reply_to_id { copy.insert("replyTo".into(), json!(reply_to)); }
        copy.insert("fromAgentId".into(), json!(from_id));
        copy.insert("fromName".into(), from.get("name").cloned().unwrap_or(Value::Null));
        copy.insert("toAgentId".into(), json!(to_id));
        copy.insert("toName".into(), to.get("name").cloned().unwrap_or(Value::Null));
        if let Some(delegation) = input.delegation { copy.insert("delegation".into(), delegation); }
        copy.insert("text".into(), json!(input.text));
        copy.insert("expectsReply".into(), json!(input.expects_reply));
        copy.insert("ts".into(), crate::wakeups::js_number(self.now()));
        copy.insert("status".into(), json!(status));
        self.with_mail(core, |mailbox, cx| mailbox.copy(cx, Value::Object(copy), conversation, false)).await
    }
}
