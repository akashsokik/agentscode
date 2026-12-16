//! ACH-389: under `"core": "rust"` podcode-core holds the paired machines (families/machines.rs runs
//! them there too, and TypeScript holds none), so mail between this Mac's agents and a paired Mac's
//! goes between the core's Mailbox and the machines in process:
//!
//! - [`MachinesMail`], the core's comms hooks: the paired agents and projects, which machines take
//!   mail now, and the send itself (machines.sendMail). The checks, the conversation and this Mac's
//!   copy are core/paired_mail.rs's (ACH-375).
//! - [`CoreSink`], the machines' mail sink: an answer from a machine goes into the core's Mailbox
//!   (manager.ts receivePaired), its report onto its issue, and how a message is doing there onto
//!   this Mac's copy (pairedStatus).

use crate::core_runtime::comms::{Comms, CommsHooks, HookFuture, Pairing};
use crate::core_runtime::issues::IssuesService;
use crate::core_runtime::runtime::Runtime;
use crate::state::mailbox::MailError;
use podcode_core::machines::core::{BoxFuture, MailFailure, MailSink, Machines};
use podcode_core::remote_view::split_remote_id;
use serde_json::Value;
use std::sync::{Arc, Weak};

/// The core's comms hooks over the machines.
pub struct MachinesMail(pub Weak<Machines>);

impl CommsHooks for MachinesMail {
    fn usage_machines(&self) -> Vec<Value> {
        self.0.upgrade().map(|m| m.usage_machines()).unwrap_or_default()
    }

    fn paired_entries<'a>(&'a self, machine: &'a str, agent: &'a str) -> HookFuture<'a, Result<Value, MailError>> {
        Box::pin(async move {
            let Some(machines) = self.0.upgrade() else { return Err(MailError { status: 409, message: "The paired machines are not running.".into() }) };
            machines.entries(machine, agent).await.map_err(|e| MailError { status: e.status, message: e.message })
        })
    }

    fn read_usage<'a>(&'a self, machine: &'a str, engine: &'a str) -> HookFuture<'a, Result<Value, MailError>> {
        Box::pin(async move {
            let Some(machines) = self.0.upgrade() else { return Err(MailError { status: 503, message: "The paired machines are not running.".into() }) };
            machines.usage(machine, engine).await.map_err(|e| MailError { status: e.status, message: e.message })
        })
    }

    fn pairing(&self) -> HookFuture<'_, Pairing> {
        let pairing = self.0.upgrade().map(|machines| {
            let paired = machines.paired();
            let list = |key: &str| paired.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
            let agents = list("agents");
            let mut can_message: Vec<String> = Vec::new();
            for machine in agents.iter().filter_map(|a| a.get("id").and_then(Value::as_str)).filter_map(split_remote_id).map(|(m, _)| m) {
                if !can_message.contains(&machine) && machines.can_message(&machine) { can_message.push(machine); }
            }
            Pairing { agents, projects: list("projects"), can_message }
        });
        Box::pin(async move { pairing.unwrap_or_default() })
    }

    fn send_paired<'a>(&'a self, machine: &'a str, body: &'a Value) -> HookFuture<'a, Result<Value, MailError>> {
        Box::pin(async move {
            let Some(machines) = self.0.upgrade() else { return Err(MailError { status: 503, message: "The paired machines are not running.".into() }) };
            // manager.ts pairedError: the machines' refusal as it is.
            machines.send_mail(machine, body).await.map_err(|e| MailError { status: e.status, message: e.message })
        })
    }
}

/// The machines' mail into the core's Mailbox.
pub struct CoreSink {
    pub core: Weak<Runtime>,
    pub comms: Arc<Comms>,
    pub issues: Arc<IssuesService>,
}

impl MailSink for CoreSink {
    fn receive(&self, machine: Value, message: Value) -> BoxFuture<'static, Result<String, MailFailure>> {
        let (core, comms, issues) = (self.core.clone(), self.comms.clone(), self.issues.clone());
        Box::pin(async move {
            let Some(core) = core.upgrade() else { return Err(MailFailure::Later("The core is stopping.".into())) };
            match comms.paired_receive(&core, issues.issues(), &machine, &message).await {
                Ok(result) => Ok(result.to_string()),
                // Not live in the core yet (a report on an issue without the issues): left there, collected again.
                Err(e) if e.status == 503 => Err(MailFailure::Later(e.message)),
                Err(e) => Err(MailFailure::Failed(e.message)),
            }
        })
    }

    fn status(&self, machine: Value, message: Value) -> BoxFuture<'static, Result<(), String>> {
        let (core, comms) = (self.core.clone(), self.comms.clone());
        Box::pin(async move {
            let Some(core) = core.upgrade() else { return Err("The core is stopping.".into()) };
            comms.paired_status(&core, &machine, &message).await;
            Ok(())
        })
    }
}
