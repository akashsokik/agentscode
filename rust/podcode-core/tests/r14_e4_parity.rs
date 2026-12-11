//! R14-E4 (ACH-531): backend assertions of mixed top-level TypeScript tests, ported to the native
//! code they now describe. Each test names the TypeScript test it came from
//! (tests/fixtures/r14-reference/e4-ledger.json); the expected values are that test's own.

use podcode_core::tool_names::ISSUE_TOOL_ALIASES;
use podcode_core::turns::claude_policy::{claude_tool_policy, super_may_use};
use serde_json::json;

/// tests/issuesRename.test.ts "the old goal commands map to the issue commands ...": the alias table.
#[test]
fn issues_rename_the_old_goal_commands_map_to_the_issue_commands() {
    assert_eq!(ISSUE_TOOL_ALIASES, &[("list_goals", "list_issues"), ("add_goal", "add_issue"), ("update_goal", "update_issue"), ("complete_goal", "complete_issue")]);
}

/// tests/issuesRename.test.ts "the SuperAgent's engine allows the old goal names (they are not
/// refused before the IDE maps them)".
#[test]
fn issues_rename_the_superagents_engine_allows_the_old_goal_names() {
    for name in ["list_goals", "add_goal", "update_goal", "complete_goal", "list_issues", "add_issue", "update_issue", "complete_issue"] {
        assert!(super_may_use(&format!("mcp__podcode__{name}")), "{name}");
    }
    let has = |agent: serde_json::Value, tool: &str| claude_tool_policy(&agent, true).allowed_tools.unwrap_or_default().iter().any(|t| t == tool);
    let sup = json!({ "role": "super", "autonomy": "readonly", "useMcp": false });
    assert!(has(sup.clone(), "mcp__podcode__add_goal") && has(sup, "mcp__podcode__add_issue"));
    let dev = json!({ "role": "dev", "autonomy": "full", "useMcp": false });
    assert!(!has(dev.clone(), "mcp__podcode__add_goal") && !has(dev, "mcp__podcode__add_issue"), "other agents get neither");
}
