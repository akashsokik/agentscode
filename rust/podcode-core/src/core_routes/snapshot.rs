//! Assemble the local AgentManager.snapshot shape; live readers supply maps in insertion order.
//! Paired-Mac merging remains the R12 view's responsibility. Nested values keep unknown fields.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotParts {
    pub agents: Vec<Value>,
    pub projects: Vec<Value>,
    pub approvals: Vec<Value>,
    pub messages: Vec<Value>,
    pub conversations: Vec<Value>,
    pub channels: Vec<Value>,
    pub settings: Value,
    pub engines: Value,
    pub models: Value,
    pub home: String,
    pub platform: String,
    pub profile: Value,
    #[serde(rename = "super")]
    pub super_view: Value,
}
pub trait SnapshotSource {
    fn refresh_projects(&mut self);
    fn snapshot_parts(&mut self) -> SnapshotParts;
}
pub fn read(source: &mut impl SnapshotSource) -> Value {
    source.refresh_projects();
    assemble(source.snapshot_parts())
}
pub fn assemble(p: SnapshotParts) -> Value {
    let messages = &p.messages[p.messages.len().saturating_sub(500)..];
    let conversations = &p.conversations[p.conversations.len().saturating_sub(200)..];
    json!({"agents":p.agents,"projects":p.projects,"approvals":p.approvals,"messages":messages,"conversations":conversations,"channels":p.channels,"settings":p.settings,"engines":p.engines,"models":p.models,"home":p.home,"platform":p.platform,"profile":p.profile,"super":p.super_view})
}
