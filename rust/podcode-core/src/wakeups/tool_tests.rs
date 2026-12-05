//! The wake tools against TypeScript's answers (tests/fixtures/wakeups/waketool-golden.json): for each
//! case the same reply or error, the same agent after it, and the same host calls in the same order.

use super::*;
use serde_json::Value;

fn golden() -> Value {
    serde_json::from_str(include_str!("../../../../tests/fixtures/wakeups/waketool-golden.json")).unwrap()
}

/// The golden's host: its issues and refs, its times, and a log of every call.
struct TableHost<'a> {
    golden: &'a Value,
    paired: bool,
    for_user: bool,
    ids: u32,
    asked: Vec<String>,
}

impl WakeToolHost for TableHost<'_> {
    fn paired_turn(&self) -> bool {
        self.paired
    }
    fn now(&self) -> f64 {
        self.golden["now"].as_f64().unwrap()
    }
    fn for_user(&mut self) -> bool {
        self.asked.push("forUser".into());
        self.for_user
    }
    fn new_id(&mut self) -> String {
        self.asked.push("newId".into());
        self.ids += 1;
        format!("cb-new{}", self.ids)
    }
    fn issue_by_ref(&mut self, reference: &str) -> Result<Value, ToolError> {
        self.asked.push(format!("issueByRef {reference}"));
        let id = self.golden["refs"].get(reference).and_then(Value::as_str);
        match id.and_then(|id| self.golden["issues"].get(id)) {
            Some(issue) => Ok(issue.clone()),
            None => Err(ToolError { status: 404, message: format!("No issue {reference}. Give its id or key (list_issues).") }),
        }
    }
    fn issue_by_id(&mut self, id: &str) -> Option<Value> {
        self.asked.push(format!("issueById {id}"));
        self.golden["issues"].get(id).cloned()
    }
    fn clock_time(&mut self, at: f64) -> String {
        self.asked.push(format!("clockTime {}", jsjson::number(at)));
        self.golden["times"].get(jsjson::number(at)).and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| format!("t{}", jsjson::number(at)))
    }
}

#[test]
fn every_case_answers_as_typescript_does() {
    let golden = golden();
    let cases = golden["cases"].as_array().unwrap();
    assert!(cases.len() > 90, "the golden has its cases");
    for case in cases {
        let name = case["name"].as_str().unwrap();
        let mut agent = case["agent"].clone();
        let mut host = TableHost { golden: &golden, paired: case["paired"] == true, for_user: case["forUser"] == true, ids: 0, asked: Vec::new() };
        let out = match wake_tool(&mut agent, case["tool"].as_str().unwrap(), &case["args"], &mut host) {
            Ok(reply) => json!({ "reply": jsjson::to_string(&reply) }),
            Err(e) => json!({ "status": e.status, "message": e.message }),
        };
        assert_eq!(out, case["out"], "{name}: the reply or error");
        assert_eq!(jsjson::to_string(&agent), case["agentAfter"].as_str().unwrap(), "{name}: the agent after");
        assert_eq!(json!(host.asked), case["asked"], "{name}: the host calls");
    }
}

#[test]
fn the_tools_are_the_four_typescript_registers() {
    assert_eq!(WAKE_TOOLS, ["schedule_checkback", "cancel_checkback", "watch_issue", "unwatch_issue"]);
}
