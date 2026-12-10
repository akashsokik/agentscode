//! The comms tool names (server/comms/tools.ts, shared/issues.ts), for the core's /api/comms dispatch
//! (core/comms_tools.rs) and the Claude policy's tool lists (turns/claude_policy.rs). Order matters:
//! COMMS_TOOLS is the order tools.ts builds it in, and a Claude session's allowedTools follow it.

/// The comms MCP server's name in tool names (`mcp__podcode__send_message`).
pub use crate::describe::COMMS_SERVER;

pub const REF_TOOLS: &[&str] = &["note_add", "decision_add", "ref_get", "ref_search"];
pub const CLAIM_TOOLS: &[&str] = &["list_ready_issues", "claim_issue", "release_issue", "submit_issue", "review_issue", "post_progress", "fail_issue", "cancel_issue", "reopen_issue", "create_issues"];
pub const WAKE_TOOLS: &[&str] = &["schedule_checkback", "cancel_checkback", "watch_issue", "unwatch_issue"];
pub const BROWSER_TOOLS: &[&str] = &["browser_open", "browser_list", "browser_close", "browser_snapshot", "browser_screenshot", "browser_console", "browser_click", "browser_type", "browser_press", "browser_eval"];
/// Browser tools that only look: the SuperAgent may read a page, never click, type or run scripts.
pub const SUPER_BROWSER_TOOLS: &[&str] = &["browser_open", "browser_list", "browser_close", "browser_snapshot", "browser_screenshot", "browser_console"];
/// COMMS_TOOLS' own names, before the ref, claim, wake and browser tools.
pub const COMMS_ONLY: &[&str] = &["list_agents", "engine_usage", "send_message", "reply", "read_messages", "set_task_summary", "remember", "forget", "delegate_task", "list_delegations", "report_result", "list_channels", "read_channel", "post_to_channel", "create_walkthrough", "openui_guide"];
/// The SuperAgent's own commands.
pub const SUPER_TOOLS: &[&str] = &["create_agent", "update_agent", "new_session", "stop_agent", "create_channel", "update_channel", "ask_user", "read_transcript", "list_issues", "add_issue", "update_issue", "complete_issue", "list_routines", "propose_routine", "take_action"];
/// Tools that only look, for the roles that check work (has_eyes).
pub const EYES_TOOLS: &[&str] = &["gh_prs", "gh_pr", "gh_runs", "gh_run", "gh_issues", "app_screenshot", "run_check", "review_sandbox"];
/// The tools a side answer of the SuperAgent may use: reads only (claude.ts SUPER_SIDE_COMMS).
pub const SUPER_SIDE_COMMS: &[&str] = &["list_agents", "read_messages", "list_delegations", "list_channels", "read_channel", "ref_get", "ref_search", "read_transcript", "list_issues", "list_routines", "gh_prs", "gh_pr", "gh_runs", "gh_run", "gh_issues"];
/// shared/issues.ts ISSUE_TOOL_ALIASES: the old goal commands and their issue commands (ACH-D38).
pub const ISSUE_TOOL_ALIASES: &[(&str, &str)] = &[("list_goals", "list_issues"), ("add_goal", "add_issue"), ("update_goal", "update_issue"), ("complete_goal", "complete_issue")];

/// tools.ts COMMS_TOOLS: COMMS_ONLY, then the ref, claim, wake and browser tools.
pub fn comms_tools() -> impl Iterator<Item = &'static str> {
    COMMS_ONLY.iter().chain(REF_TOOLS).chain(CLAIM_TOOLS).chain(WAKE_TOOLS).chain(BROWSER_TOOLS).copied()
}

/// tools.ts hasEyes: the SuperAgent, reviewers and testers.
pub fn has_eyes(role: &str) -> bool { matches!(role, "super" | "reviewer" | "tester") }
