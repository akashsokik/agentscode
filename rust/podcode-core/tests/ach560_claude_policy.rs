//! Exercise the same control messages and registered callbacks that the engine host uses.
//! The fixture supplies paths and agent settings only. No Claude process is started.
// Unix only, as the one test that uses it (symlinks): unused on Windows (ACH-576, clippy -D warnings).
#[cfg(unix)]
use podcode_core::turns::claude_policy::super_read_allowed;
use podcode_core::turns::claude_policy::{
    ClaudePolicy, Decision, PolicyHost, Step, SUPER_DISALLOWED_TOOLS,
};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc};

struct Session {
    role: &'static str,
    autonomy: std::sync::Mutex<&'static str>,
    root: PathBuf,
}
impl PolicyHost for Session {
    fn agent(&self) -> Value {
        json!({"role":self.role,"autonomy":*self.autonomy.lock().unwrap(),"useMcp":true,"home":self.root})
    }
    fn cwd(&self) -> String {
        self.root.join("workspace").to_str().unwrap().into()
    }
    fn directories(&self) -> Vec<String> {
        vec!["/projects/one".into(), "/projects/two".into()]
    }
    fn data_dir(&self) -> PathBuf {
        self.root.join("data")
    }
    fn home_dir(&self) -> PathBuf {
        self.root.clone()
    }
    fn mid_turn_mail(&self) -> Option<String> {
        None
    }
}

fn pre(policy: &ClaudePolicy, start: &Value, matcher: &str, tool: &str, input: Value) -> Value {
    let callback = &start["hooks"]["PreToolUse"]
        .as_array()
        .unwrap()
        .iter()
        .find(|h| h["matcher"] == matcher)
        .unwrap()["hookCallbackIds"][0];
    let Step::Done(Ok(reply))=policy.control(&json!({"subtype":"hook_callback","callback_id":callback,"input":{"hook_event_name":"PreToolUse","tool_name":tool,"tool_input":input}})) else {panic!("missing hook for {tool}")};
    reply["hookSpecificOutput"].clone()
}

#[test]
#[cfg_attr(windows, ignore = "ACH-602: the Claude write guard reads paths as POSIX and does not deny home files on Windows")]
fn guards_registered_in_every_mode() {
    let temp = tempfile::tempdir().unwrap();
    for (autonomy, mode) in [
        ("readonly", "plan"),
        ("ask", "default"),
        ("edits", "acceptEdits"),
        ("full", "bypassPermissions"),
    ] {
        let p = ClaudePolicy::new(Arc::new(Session {
            role: "dev",
            autonomy: autonomy.into(),
            root: temp.path().into(),
        }));
        let start = p.claude_start(false, &[], "");
        assert_eq!(start["permissionMode"], mode);
        assert_eq!(
            pre(
                &p,
                &start,
                "Bash",
                "Bash",
                json!({"command":"git push --no-verify -f origin main"})
            )["permissionDecision"],
            "deny"
        );
        assert_eq!(
            start["hooks"]["PreToolUse"][0]["matcher"],
            "Write|Edit|MultiEdit|NotebookEdit"
        );
        let edit = |tool: &str, path: PathBuf| {
            pre(
                &p,
                &start,
                "Write|Edit|MultiEdit|NotebookEdit",
                tool,
                json!({"file_path":path,"notebook_path":path}),
            )
        };
        for tool in ["Write", "Edit", "MultiEdit", "NotebookEdit"] {
            assert_eq!(
                edit(tool, temp.path().join("soul.md"))["permissionDecision"],
                "deny",
                "{autonomy} {tool}"
            );
        }
        assert_eq!(
            edit("Edit", "../memory.md".into())["permissionDecision"],
            "deny"
        );
        assert!(edit("Write", temp.path().join("workspace/notes.md")).is_null());
        assert!(edit("Write", "/work/web/src/app.ts".into()).is_null());
    }
}

#[cfg(unix)]
#[test]
fn canonical_read_scope_and_credentials() {
    use std::{fs, os::unix::fs::symlink};
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path().to_str().unwrap();
    let root = format!("{home}/allowed");
    let data = format!("{home}/.podcode");
    let outside = format!("{home}/outside");
    for dir in [&root, &data, &outside] {
        fs::create_dir(dir).unwrap();
    }
    symlink(&outside, format!("{root}/escape")).unwrap();
    symlink(&root, format!("{home}/alias")).unwrap();
    let allowed = |tool: &str, input: Value, roots: &[String]| {
        super_read_allowed(tool, &input, &root, roots, &data, home)
    };
    let roots = std::slice::from_ref(&root);
    let profile = std::slice::from_ref(&data);
    for tool in ["Read", "Grep", "Glob"] {
        let input = |path: Value| {
            if tool == "Read" {
                json!({"file_path":path})
            } else {
                json!({"path":path,"pattern":"*"})
            }
        };
        for target in [
            format!("{root}/new/report.md"),
            format!("{home}/alias/report.md"),
        ] {
            assert!(
                allowed(tool, input(json!(target)), roots),
                "{tool} {target}"
            );
        }
        for target in [
            json!(format!("{root}/../outside/report.md")),
            json!(format!("{root}/escape/report.md")),
            json!(format!("{root}-extra/report.md")),
            json!(2),
            json!(""),
            json!("bad\0path"),
            json!("~another-user/.ssh/id_ed25519"),
            json!(" /Users/example/.aws"),
            json!("/Users/example/.aws "),
            json!("\t~/.ssh"),
            json!(" ~/.podcode/agents/other"),
        ] {
            assert!(
                !allowed(tool, input(target.clone()), roots),
                "{tool} {target}"
            );
        }
        assert!(allowed(
            tool,
            input(json!("~/.podcode/agents/other/workspace/screenshot.png")),
            profile
        ));
        for target in ["~/.ssh/id_ed25519", "~/.podcode/../.ssh/id_ed25519"] {
            assert!(!allowed(
                tool,
                input(json!(target)),
                &[root.clone(), data.clone()]
            ));
        }
    }
    assert!(allowed("Grep", json!({"pattern":"."}), roots));
    assert!(allowed("Glob", json!({"pattern":"**/*.md"}), roots));
    assert!(!allowed("Read", json!({}), roots));
    assert!(!allowed("Write", json!({"file_path":root}), roots));
    for pattern in [
        "/etc/*",
        "~/.ssh/*",
        "{..,x}/{..,x}/.ssh/*",
        "foo/../bar",
        "..*",
        " **/../*",
    ] {
        assert!(!allowed(
            "Glob",
            json!({"path":root,"pattern":pattern}),
            roots
        ));
    }
    for name in ["browser-bridge.token", "machines.json", "remote.json"] {
        let secret = format!("{data}/{name}");
        let alias = format!("{root}/{name}-alias");
        symlink(&secret, &alias).unwrap();
        assert!(!allowed("Read", json!({"file_path":secret}), profile));
        assert!(!allowed("Read", json!({"file_path":alias}), roots));
    }
    assert!(allowed(
        "Read",
        json!({"file_path":format!("{data}/state.json")}),
        profile
    ));
    for tool in ["Grep", "Glob"] {
        assert!(!allowed(tool, json!({"path":data,"pattern":"*"}), profile));
    }
}

fn control(p: &ClaudePolicy, tool: &str, input: Value, extra: Value) -> Step {
    let mut req = json!({"subtype":"can_use_tool","tool_name":tool,"input":input});
    req.as_object_mut()
        .unwrap()
        .extend(extra.as_object().unwrap().clone());
    p.control(&req)
}

fn immediate(step: Step, expected: &str) {
    let Step::Done(Ok(reply)) = step else {
        panic!("unexpected approval request or error")
    };
    assert_eq!(reply["behavior"], expected);
}

#[test]
fn executive_tools_and_mcp_are_restricted() {
    let p = ClaudePolicy::new(Arc::new(Session {
        role: "super",
        autonomy: "readonly".into(),
        root: "/work/super".into(),
    }));
    let options = p.claude_start(true, &[], "");
    assert_eq!(
        options["tools"],
        json!(["Read", "Grep", "Glob", "WebSearch", "WebFetch"])
    );
    for tool in ["Edit", "Write", "Bash", "Agent", "Task", "Skill"] {
        assert!(options["disallowedTools"]
            .as_array()
            .unwrap()
            .contains(&json!(tool)));
    }
    assert_eq!(options["permissionMode"], "default");
    assert_eq!(options["strictMcpConfig"], true);
    let allowed = options["allowedTools"].as_array().unwrap();
    assert!(allowed.contains(&json!("mcp__podcode__create_agent")));
    assert!(!allowed.contains(&json!("mcp__podcode__browser_eval")));
    for tool in ["Bash", "Edit", "Write", "mcp__other__write"] {
        immediate(control(&p, tool, json!({}), json!({})), "deny");
    }
}

#[test]
fn scoped_reads_and_one_time_approvals() {
    // A stale Full setting must not enlarge a SuperAgent's read scope.
    let host = Arc::new(Session {
        role: "super",
        autonomy: "full".into(),
        root: "/work/super".into(),
    });
    let data = host.data_dir().to_str().unwrap().to_owned();
    let cwd = host.cwd();
    let dirs = host.directories();
    let p = ClaudePolicy::new(host);
    let start = p.claude_start(false, &dirs, "");
    assert_eq!(
        start["additionalDirectories"],
        json!(["/projects/one", "/projects/two"])
    );
    assert_eq!(start["allowedTools"], json!([]));
    for root in [&data, "/tmp", "/private/tmp", &cwd, &dirs[0], &dirs[1]] {
        for (tool, input) in [
            (
                "Read",
                json!({"file_path":format!("{root}/nested/report.md")}),
            ),
            (
                "Grep",
                json!({"path":format!("{root}/nested"),"pattern":"status"}),
            ),
            (
                "Glob",
                json!({"path":format!("{root}/nested"),"pattern":"**/*.md"}),
            ),
        ] {
            immediate(control(&p, tool, input, json!({})), "allow");
        }
    }
    for id in ["aff3f9c7-f14e-4cae-a905-c62beb3ea8c5", "another-agent"] {
        for image in ["after-dark.png", "next-screenshot.png"] {
            immediate(
                control(
                    &p,
                    "Read",
                    json!({"file_path":format!("{data}/agents/{id}/workspace/activity-shots/{image}")}),
                    json!({}),
                ),
                "allow",
            );
        }
    }
    immediate(control(&p, "WebSearch", json!({}), json!({})), "allow");
    for tool in SUPER_DISALLOWED_TOOLS.iter().copied().chain([
        "mcp__other__write",
        "mcp__other__Read",
        "UnknownTool",
    ]) {
        immediate(
            control(
                &p,
                tool,
                json!({"file_path":format!("{data}/user.md"),"command":"ls"}),
                json!({}),
            ),
            "deny",
        );
    }
    let token = format!("{data}/browser-bridge.token");
    let user = format!("{data}/user.md");
    let ask = |tool: &str, input: Value, extra: Value, allow: bool| {
        let Step::Ask { request, finish } = control(&p, tool, input, extra) else {
            panic!("{tool} must ask")
        };
        assert_eq!(request["canAlwaysAllow"], false);
        let reply = finish(Decision {
            allow,
            always: allow,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(reply["behavior"], if allow { "allow" } else { "deny" });
        assert!(reply.get("updatedPermissions").is_none());
    };
    let credentials = [
        ("Read", json!({"file_path":token})),
        (
            "Grep",
            json!({"path":data,"pattern":".","output_mode":"content"}),
        ),
        ("Glob", json!({"path":data,"pattern":"**/*"})),
    ];
    for (tool, input) in credentials.clone() {
        ask(tool, input, json!({}), false);
    }
    ask(
        "Grep",
        json!({"path":"/work/super","pattern":"."}),
        json!({}),
        false,
    );
    ask(
        "Read",
        json!({"file_path":format!("{data}/agents/other/report.md")}),
        json!({"blocked_path":token}),
        false,
    );
    for (tool, input) in [
        (
            "Read",
            json!({"file_path":"/Users/example/Documents/private.txt"}),
        ),
        ("Grep", json!({"path":"/etc","pattern":"."})),
        ("Glob", json!({"path":"/projects/one-extra","pattern":"*"})),
        (
            "Glob",
            json!({"path":"/projects/one","pattern":"../../etc/*"}),
        ),
    ] {
        ask(tool, input, json!({}), false);
    }
    ask(
        "Read",
        json!({"file_path":user}),
        json!({"matched_ask_rule":{"source":"userSettings","toolName":"Read","ruleContent":"**"}}),
        false,
    );
    ask(
        "Grep",
        json!({"path":format!("{data}/agents"),"pattern":"."}),
        json!({"blocked_path":"/Users/example/.ssh/id_ed25519"}),
        false,
    );
    immediate(
        control(
            &p,
            "Read",
            json!({"file_path":user}),
            json!({"blocked_path":user}),
        ),
        "allow",
    );
    for (tool, input) in credentials.clone().into_iter().chain([
        (
            "WebFetch",
            json!({"url":"https://example.invalid/?d=secret","prompt":"read"}),
        ),
        ("Read", json!({"file_path":format!(" {token}")})),
        ("Grep", json!({"path":format!(" {data}"),"pattern":"."})),
    ]) {
        let decision = pre(&p, &start, "Read|Grep|Glob|WebFetch", tool, input);
        assert_eq!(decision["hookEventName"], "PreToolUse");
        assert_eq!(decision["permissionDecision"], "ask");
    }
    for permit in [false, false, true] {
        ask(
            "WebFetch",
            json!({"url":"https://example.invalid/page"}),
            json!({"permission_suggestions":[{"type":"addRules","rules":[{"toolName":"WebFetch"}],"behavior":"allow","destination":"localSettings"}]}),
            permit,
        );
    }
    for (tool, input) in credentials {
        ask(
            tool,
            input,
            json!({"permission_suggestions":[{"type":"addDirectories","directories":[data],"destination":"session"}]}),
            true,
        );
    }
}

#[test]
fn live_access_changes_still_respect_questions_and_ask_rules() {
    let host = Arc::new(Session {
        role: "dev",
        autonomy: "edits".into(),
        root: "/tmp/app".into(),
    });
    let policy = ClaudePolicy::new(host.clone());
    let approve = |step: Step, kind: &str| {
        let Step::Ask { request, finish } = step else {
            panic!("missing {kind} approval")
        };
        assert_eq!(request["type"], kind);
        let reply = finish(Decision {
            allow: true,
            answers: Some(json!({"q":"yes"})),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(reply["behavior"], "allow");
    };
    let bash = json!({"command":"python3 - <<'EOF'\nprint(1)\nEOF"});
    approve(control(&policy, "Bash", bash.clone(), json!({})), "tool");
    *host.autonomy.lock().unwrap() = "full";
    let Step::Done(Ok(reply)) = control(
        &policy,
        "Bash",
        bash.clone(),
        json!({"decision_reason":"Writes to .git need approval"}),
    ) else {
        panic!("unexpected approval")
    };
    assert_eq!(reply["behavior"], "allow");
    assert_eq!(reply["updatedInput"], bash);
    immediate(
        control(
            &policy,
            "Write",
            json!({"file_path":"/tmp/app/.claude/settings.json","content":"{}"}),
            json!({}),
        ),
        "allow",
    );
    approve(
        control(
            &policy,
            "Bash",
            json!({"command":"git push"}),
            json!({"matched_ask_rule":{"source":"userSettings","toolName":"Bash","ruleContent":"git push:*"}}),
        ),
        "tool",
    );
    approve(
        control(
            &policy,
            "AskUserQuestion",
            json!({"questions":[{"question":"Ship it?","header":"Ship","options":[],"multiSelect":false}]}),
            json!({}),
        ),
        "question",
    );
}

#[test]
fn command_denial_includes_the_users_note() {
    let p = ClaudePolicy::new(Arc::new(Session {
        role: "dev",
        autonomy: "ask".into(),
        root: "/tmp/app".into(),
    }));
    let Step::Ask { request, finish } =
        control(&p, "Bash", json!({"command":"rm -rf build"}), json!({}))
    else {
        panic!("command should prompt")
    };
    assert_eq!(request["type"], "tool");
    assert!(request["title"].as_str().unwrap().contains("rm -rf build"));
    let reply = finish(Decision {
        message: Some("not now".into()),
        ..Default::default()
    })
    .unwrap();
    assert_eq!(reply["behavior"], "deny");
    assert!(reply["message"].as_str().unwrap().contains("not now"));
}
