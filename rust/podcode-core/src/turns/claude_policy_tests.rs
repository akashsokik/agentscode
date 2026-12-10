//! ClaudePolicy against TypeScript's (ACH-392): testdata/claude-policy/oracle.mjs runs claude.ts,
//! pushGuard.ts and an ExternalRunner's claudeStart and control over the cases in cases.json; this
//! replays them. The tool lists, the push-check commands and the start objects are pure and replay
//! everywhere; the control steps read a scratch folder made as the oracle made it, so they run where
//! paths, links and realpath are Unix's.

use super::*;
use std::sync::Mutex;

fn cases() -> Value {
    let file = concat!(env!("CARGO_MANIFEST_DIR"), "/testdata/claude-policy/cases.json");
    serde_json::from_str(&std::fs::read_to_string(file).expect("cases.json (testdata/claude-policy/oracle.mjs writes it)")).unwrap()
}

/// A host as the oracle's ExternalRunner context: the agent, folders, mail, and the warnings logged.
struct Host {
    agent: Value,
    cwd: String,
    directories: Vec<String>,
    data_dir: PathBuf,
    home: PathBuf,
    mail: Option<String>,
    warnings: Mutex<Vec<String>>,
}

impl PolicyHost for Host {
    fn agent(&self) -> Value { self.agent.clone() }
    fn cwd(&self) -> String { self.cwd.clone() }
    fn directories(&self) -> Vec<String> { self.directories.clone() }
    fn data_dir(&self) -> PathBuf { self.data_dir.clone() }
    fn home_dir(&self) -> PathBuf { self.home.clone() }
    fn mid_turn_mail(&self) -> Option<String> { self.mail.clone() }
    fn warn(&self, text: &str) { self.warnings.lock().unwrap().push(text.to_string()); }
}

fn host(agent: Value, root: &str, mail: Option<String>) -> Arc<Host> {
    Arc::new(Host {
        agent,
        cwd: format!("{root}/work"),
        directories: vec![format!("{root}/extra")],
        data_dir: PathBuf::from(format!("{root}/data")),
        home: PathBuf::from(format!("{root}/home")),
        mail,
        warnings: Mutex::new(Vec::new()),
    })
}

/// ToolPolicy as claudeToolPolicy's object, undefined fields left out.
fn policy_json(p: &ToolPolicy) -> Value {
    let mut out = Map::new();
    if let Some(t) = &p.tools { out.insert("tools".into(), json!(t)); }
    if let Some(t) = &p.disallowed_tools { out.insert("disallowedTools".into(), json!(t)); }
    if let Some(t) = &p.allowed_tools { out.insert("allowedTools".into(), json!(t)); }
    if let Some(m) = p.permission_mode { out.insert("permissionMode".into(), json!(m)); }
    out.insert("strictMcpConfig".into(), json!(p.strict_mcp_config));
    Value::Object(out)
}

#[test]
fn tool_lists_push_checks_and_start_objects_match_typescript() {
    let c = cases();
    for case in c["toolPolicy"].as_array().unwrap() {
        let agent = &c["agents"][case["agent"].as_str().unwrap()];
        assert_eq!(policy_json(&claude_tool_policy(agent, case["comms"] == true)), case["policy"], "{} comms {}", case["agent"], case["comms"]);
    }
    for case in c["mayUse"].as_array().unwrap() {
        assert_eq!(super_may_use(case["tool"].as_str().unwrap()), case["may"] == true, "{case}");
    }
    assert_eq!(json!(super_side_tools()), c["sideTools"], "superSideTools");
    for case in c["commands"].as_array().unwrap() {
        assert_eq!(json!(disables_push_guard(case["command"].as_str().unwrap())), case["problem"], "{:?}", case["command"]);
    }
    for case in c["starts"].as_array().unwrap() {
        let agent = c["agents"][case["agent"].as_str().unwrap()].clone();
        let policy = ClaudePolicy::new(host(agent, "<ROOT>", None));
        // The oracle's folders, kept as <ROOT>: the start object only carries them.
        let dirs: Vec<String> = case["directories"].as_array().unwrap().iter().map(|d| d.as_str().unwrap().to_string()).collect();
        let got = policy.claude_start(case["comms"] == true, &dirs, "Be brief.");
        assert_eq!(serde_json::to_string(&got).unwrap(), serde_json::to_string(&case["claude"]).unwrap(), "{}", case["agent"]);
    }
}

/// The oracle's scratch folder, made the same way under /var/tmp (never under /tmp, which the
/// SuperAgent may read without asking: a pass must not mean every read was let through).
#[cfg(unix)]
fn scratch(layout: &Value) -> tempfile::TempDir {
    let dir = tempfile::Builder::new().prefix("podcode-claude-policy-").tempdir_in("/var/tmp").expect("a scratch folder under /var/tmp");
    let real = std::fs::canonicalize(dir.path()).unwrap();
    assert!(!real.starts_with("/tmp") && !real.starts_with("/private/tmp"), "{} is under /tmp", real.display());
    for item in layout.as_array().unwrap() {
        let rel = item.get("file").or_else(|| item.get("link")).and_then(Value::as_str).unwrap();
        let at = dir.path().join(rel);
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        match item.get("file") {
            Some(_) => std::fs::write(&at, item["text"].as_str().unwrap()).unwrap(),
            None => std::os::unix::fs::symlink(item["to"].as_str().unwrap(), &at).unwrap(),
        }
    }
    dir
}

#[cfg(unix)]
#[test]
fn control_requests_are_answered_as_typescripts_external_runner_answers_them() {
    let c = cases();
    let dir = scratch(&c["layout"]);
    let root = dir.path().to_str().unwrap().to_string();
    let real = std::fs::canonicalize(dir.path()).unwrap().to_str().unwrap().to_string();
    let put = |v: &Value| -> Value { serde_json::from_str(&serde_json::to_string(v).unwrap().replace("<ROOT>", &root)).unwrap() };
    let rooted = |v: &Value| -> Value { serde_json::from_str(&serde_json::to_string(v).unwrap().replace(&real, "<ROOT>").replace(&root, "<ROOT>")).unwrap() };
    let mut failures = Vec::new();
    for (i, step) in c["steps"].as_array().unwrap().iter().enumerate() {
        let agent = put(&c["agents"][step["agent"].as_str().unwrap()]);
        let h = host(agent, &root, step["mail"].as_str().map(String::from));
        let policy = ClaudePolicy::new(h.clone());
        let request = put(&step["request"]);
        let mut asked = Vec::new();
        let answer = match policy.control(&request) {
            Step::Done(r) => r,
            Step::Ask { request, finish } => {
                asked.push(request);
                finish(if step["decision"].is_null() { Decision::cancelled() } else { Decision::from_json(&step["decision"]) })
            }
        };
        let answer = match answer { Ok(response) => json!({ "response": response }), Err(error) => json!({ "error": error }) };
        let got = json!({ "asked": rooted(&json!(asked)), "answer": rooted(&answer), "warnings": rooted(&json!(*h.warnings.lock().unwrap())) });
        let want = json!({ "asked": step["asked"], "answer": step["answer"], "warnings": step["warnings"] });
        if serde_json::to_string(&got).unwrap() != serde_json::to_string(&want).unwrap() {
            failures.push(format!("step {i} ({} {}):\n  rust: {}\n    ts: {}", step["agent"], step["request"], got, want));
        }
    }
    assert!(failures.is_empty(), "{} of {} steps differ:\n{}", failures.len(), c["steps"].as_array().unwrap().len(), failures.join("\n"));
}

#[test]
fn a_cancelled_question_is_dismissed_with_cancelled() {
    let policy = ClaudePolicy::new(host(json!({ "role": "dev", "autonomy": "ask", "name": "Ada" }), "/nowhere", None));
    let Step::Ask { request, finish } = policy.control(&json!({ "subtype": "can_use_tool", "tool_name": "AskUserQuestion", "input": { "questions": [{ "question": "Which?" }] }, "tool_use_id": "t" })) else { panic!("a question asks") };
    assert_eq!(request["type"], "question");
    assert_eq!(finish(Decision::cancelled()).unwrap(), json!({ "behavior": "deny", "message": "Cancelled.", "toolUseID": "t" }));
}
