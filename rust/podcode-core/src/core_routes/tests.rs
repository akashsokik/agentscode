use super::*;
use serde_json::{json, Value};
fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/core_routes/cases.json")).unwrap()
}
#[test]
fn settings_match_typescript_validation_order_and_effects() {
    let cases = cases();
    for case in cases["settings"].as_array().unwrap() {
        let actual = settings::update(
            &cases["settingsCurrent"],
            &case["patch"],
            case["superId"].as_str().map(String::from),
        );
        let actual = match actual {
            Ok(value) => serde_json::to_value(value).unwrap(),
            Err(error) => serde_json::to_value(error).unwrap(),
        };
        assert_eq!(actual, case["expected"], "patch {}", case["patch"]);
    }
}
#[test]
fn snapshot_preserves_input_order_unknown_fields_and_truncates_only_histories() {
    let cases = cases();
    let parts = serde_json::from_value(cases["snapshot"]["parts"].clone()).unwrap();
    assert_eq!(snapshot::assemble(parts), cases["snapshot"]["expected"]);
}
#[test]
fn model_catalogs_match_typescript() {
    for case in cases()["models"].as_array().unwrap() {
        let a = &case["args"];
        let d = &case["data"];
        let actual = match case["op"].as_str().unwrap() {
            "empty" => models::empty(a[0].as_str().unwrap()),
            "orcaLines" => json!(models::parse_orca_lines(a[0].as_str().unwrap())),
            "agyOptions" => json!(models::antigravity_options(a[0].as_str().unwrap())),
            "problem" => json!(models::listing_problem(a[0].as_str().unwrap())),
            "providers" => models::orca_providers(a[0].as_str()).unwrap_or(Value::Null),
            "orcaCatalog" => models::orca_catalog(a[0].as_str(), &a[1]).unwrap_or(Value::Null),
            "tiers" => models::codex_tiers(&a[0]),
            "codex" => models::codex(
                d["catalog"].as_array().unwrap(),
                d["config"]["model"].as_str(),
                d["config"]["model_reasoning_effort"].as_str(),
            ),
            "claude" => models::claude(d["list"].as_array().unwrap(), &d["settings"]),
            "orca" => {
                models::orca(
                    d["providers"].as_str(),
                    &d["catalogs"],
                    d["lines"].as_str(),
                    &d["settings"],
                )
                .0
            }
            "agy" => models::antigravity(d["listed"].as_str()),
            op => panic!("missing model operation {op}"),
        };
        assert_eq!(actual, case["expected"], "case {case}");
    }
}
#[test]
fn event_shapes_match_every_source_variant_and_roundtrip_unknown_fields() {
    let cases = cases();
    let shapes: Vec<_> = events::SHAPES
        .iter()
        .map(|(kind, required)| json!({"type":kind,"required":required}))
        .collect();
    assert_eq!(json!(shapes), cases["eventShapes"]);
    for event in cases["events"].as_array().unwrap() {
        let mut event = event.clone();
        event["future"] = json!({"kept":true});
        assert_eq!(
            events::ServerEvent::parse(event.clone())
                .unwrap()
                .into_value(),
            event
        );
    }
    assert!(events::ServerEvent::parse(json!({"type":"not-an-event"})).is_err());
    assert!(events::ServerEvent::parse(json!({"type":"agentRemoved"})).is_err());
}
#[test]
fn hub_matches_local_override_remote_projection_and_scope() {
    use events::*;
    let cases = cases();
    let expected = &cases["hub"];
    let mut hub = Hub::default();
    hub.add("local".into(), true, None);
    hub.add(
        "remote".into(),
        true,
        Some(Box::new(|e| {
            if e.value()["type"] == "refs" {
                None
            } else {
                let mut v = e.value().clone();
                v["view"] = json!("remote");
                Some(v)
            }
        })),
    );
    hub.add("closed".into(), false, None);
    let original = ServerEvent::parse(expected["original"].clone()).unwrap();
    let local = ServerEvent::parse(expected["local"].clone()).unwrap();
    let refs = ServerEvent::parse(json!({"type":"refs"})).unwrap();
    let mut frames = json!({"local":[],"remote":[],"closed":[]});
    for (event, alternate, audience) in [
        (&original, Some(&local), Audience::All),
        (&refs, None, Audience::All),
        (&original, None, Audience::Remote),
        (&local, None, Audience::Local),
    ] {
        for (id, text) in hub.broadcast(event, alternate, audience) {
            frames[&id]
                .as_array_mut()
                .unwrap()
                .push(serde_json::from_str(&text).unwrap());
        }
    }
    assert_eq!(frames, expected["frames"]);
    assert_eq!(hub.send("remote", &refs).unwrap(), "{\"type\":\"refs\"}");
    hub.remove("local");
    hub.set_open("remote", false);
    assert!(hub.broadcast(&original, None, Audience::All).is_empty());
}

#[tokio::test]
async fn route_controllers_match_typescript_calls_arguments_and_responses() {
    use routes::*;
    struct Recording {
        calls: Vec<Call>,
        results: Value,
    }
    impl Host for Recording {
        fn call(&mut self, call: Call) -> HostResult<'_> {
            let key = format!("{}.{}", call.service, call.operation);
            let result = self
                .results
                .get(&key)
                .cloned()
                .unwrap_or_else(|| json!({"result":key}));
            self.calls.push(call);
            Box::pin(async move { Ok(result) })
        }
    }
    let cases = cases();
    let mut host = Recording {
        calls: vec![],
        results: cases["routes"]["results"].clone(),
    };
    for case in cases["routes"]["cases"].as_array().unwrap() {
        host.calls.clear();
        let request: Request = serde_json::from_value(case["request"].clone()).unwrap();
        // Recorded from TypeScript, which still mounted the aliases dropped at R14 (ACH-579): not routes here.
        if dropped_at_r14(&request.method, &request.path) {
            assert!(route(&request).unwrap().is_none(), "dropped at R14: {}", case["request"]);
            continue;
        }
        let actual = match route(&request) {
            Err(error) => serde_json::to_value(error).unwrap(),
            Ok(Some(plan)) => {
                let response = execute(&mut host, plan).await.unwrap();
                json!({"calls":host.calls,"response":response})
            }
            Ok(None) => panic!("Missing route {} {}", request.method, request.path),
        };
        assert_eq!(actual, case["expected"], "request {}", case["request"]);
    }
    for path in [
        "/api/notes",
        "/api/refs",
        "/api/github/prs",
        "/api/files/tree",
        "/api/super/goals/x/retry",
    ] {
        assert!(route(&Request {
            method: "GET".into(),
            path: path.into(),
            ..Default::default()
        })
        .unwrap()
        .is_none());
    }
    let p = route(&Request {
        method: "HEAD".into(),
        path: "/api/agents/a%2Fb/memory/".into(),
        ..Default::default()
    })
    .unwrap()
    .unwrap();
    assert_eq!(p.calls[0].args, vec![Argument::Value(json!("a/b"))]);
    assert!(route(&Request {
        method: "GET".into(),
        path: "/api/agents/%FF/memory".into(),
        ..Default::default()
    })
    .is_err());
}
#[tokio::test]
async fn route_host_failure_stops_later_side_effects() {
    struct Failed(usize);
    impl routes::Host for Failed {
        fn call(&mut self, _: routes::Call) -> routes::HostResult<'_> {
            self.0 += 1;
            Box::pin(async {
                Err(ApiError {
                    status: 404,
                    error: "Project not found.".into(),
                })
            })
        }
    }
    let mut host = Failed(0);
    let plan = routes::route(&routes::Request {
        method: "DELETE".into(),
        path: "/api/projects/missing".into(),
        ..Default::default()
    })
    .unwrap()
    .unwrap();
    assert_eq!(
        routes::execute(&mut host, plan).await.unwrap_err().status,
        404
    );
    assert_eq!(
        host.0, 1,
        "terminal cleanup must not run when project removal fails"
    );
}
#[test]
fn frontmatter_and_boot_match_typescript() {
    let cases = cases();
    for case in cases["frontmatter"].as_array().unwrap() {
        assert_eq!(
            serde_json::to_value(skills::parse_frontmatter(case["input"].as_str().unwrap()))
                .unwrap(),
            case["expected"]
        );
    }
    assert_eq!(
        boot::without_script_overrides(&cases["boot"]["env"]),
        cases["boot"]["expected"]
    );
    let mut env = serde_json::Map::new();
    for suffix in boot::SCRIPT_OVERRIDES {
        for prefix in ["PODCODE", "AGENTSCODE"] {
            env.insert(format!("{prefix}_{suffix}"), json!("override"));
        }
    }
    env.insert("PODCODE_HOME".into(), json!("keep"));
    let removed = boot::scrub_script_overrides(&mut env);
    assert_eq!(removed.len(), 22);
    assert_eq!(
        env,
        json!({"PODCODE_HOME":"keep"}).as_object().unwrap().clone()
    );
    assert_eq!(
        boot::health(
            &[
                json!({"status":"working"}),
                json!({"status":"waiting"}),
                json!({"status":"idle"})
            ],
            1,
            2,
            3,
            false,
            Value::Null
        ),
        json!({"ok":true,"busyAgents":2,"askingUser":1,"queued":2,"held":3,"window":false,"rendererError":null})
    );
    for case in cases["health"].as_array().unwrap() {
        let i = &case["input"];
        assert_eq!(
            boot::health(
                i["agents"].as_array().unwrap(),
                i["asking"].as_array().unwrap().len(),
                i["queued"].as_u64().unwrap() as usize,
                i["held"].as_u64().unwrap() as usize,
                i["window"].as_bool().unwrap(),
                i["rendererError"].clone()
            ),
            case["expected"]
        );
    }
    assert!(OPENUI_GUIDE.contains("openui-lang"));
}
#[cfg(unix)]
#[test]
fn skill_discovery_matches_typescript_precedence_plugins_symlinks_and_depth() {
    use std::{fs, path::Path};
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let cases = cases();
    let data = &cases["skills"];
    for (name, text) in data["files"].as_object().unwrap() {
        let file = root.join(name);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(
            file,
            text.as_str()
                .unwrap()
                .replace("$ROOT", root.to_str().unwrap()),
        )
        .unwrap();
    }
    for (name, target) in data["links"].as_object().unwrap() {
        std::os::unix::fs::symlink(target.as_str().unwrap(), root.join(name)).unwrap();
    }
    for engine in models::ENGINES {
        let actual: Vec<_> = skills::discover(engine, &root.join("project"), &root.join("home"))
            .into_iter()
            .map(|c| json!({"body":skills::command_body(&c),"command":c}))
            .collect();
        let normalized: Value = serde_json::from_str(
            &serde_json::to_string(&actual)
                .unwrap()
                .replace(root.to_str().unwrap(), "$ROOT"),
        )
        .unwrap();
        assert_eq!(normalized, data["expected"][engine], "{engine}");
    }
    let mut cache = skills::Cache::default();
    let cwd = root.join("project");
    let home = root.join("home");
    let before = cache.commands("claude", &cwd, &home, 100);
    let file = cwd.join(".claude/commands/new.md");
    fs::write(&file, "New").unwrap();
    assert_eq!(cache.commands("claude", &cwd, &home, 10_099), before);
    assert_eq!(
        cache.commands("claude", &cwd, &home, 10_100).len(),
        before.len() + 1
    );
    assert!(skills::discover(
        "claude",
        Path::new("/nonexistent-ACH-275"),
        Path::new("/nonexistent-ACH-275")
    )
    .is_empty());
}

#[tokio::test]
async fn model_discovery_uses_only_injected_io_and_preserves_failed_refreshes() {
    use models::*;
    use std::{collections::HashMap, path::Path, sync::Mutex};
    #[derive(Default)]
    struct Io {
        files: HashMap<String, String>,
        replies: HashMap<String, ProbeReply>,
        probes: Mutex<Vec<Probe>>,
        claude: Mutex<Vec<ClaudeProbe>>,
    }
    impl DiscoveryIo for Io {
        fn read(&self, p: &Path) -> Option<String> {
            // Path::join puts a backslash after "/fixture/codex" on Windows; the fixture keys use `/` (ACH-372).
            let key = p.to_str().unwrap();
            let key = if cfg!(windows) { key.replace('\\', "/") } else { key.to_string() };
            self.files.get(&key).cloned()
        }
        fn run(&self, p: Probe) -> ProbeFuture<'_, ProbeReply> {
            let reply = self
                .replies
                .get(&p.args.join(" "))
                .cloned()
                .unwrap_or_default();
            self.probes.lock().unwrap().push(p);
            Box::pin(async move { reply })
        }
        fn claude(&self, p: ClaudeProbe) -> ProbeFuture<'_, Result<Vec<Value>, String>> {
            self.claude.lock().unwrap().push(p);
            Box::pin(async { Err("fixture probe timeout".into()) })
        }
    }
    let mut io = Io::default();
    io.files.insert(
        "/fixture/codex/models_cache.json".into(),
        r#"{"models":[{"slug":"cached","display_name":"Cached"}]}"#.into(),
    );
    io.files.insert(
        "/fixture/codex/config.toml".into(),
        "model = \"cached\"\nmodel_reasoning_effort = \"high\"\n[profile]\nmodel = \"wrong\""
            .into(),
    );
    let env = HashMap::from([("CODEX_HOME".into(), "/fixture/codex".into())]);
    let home = Path::new("/fixture/home");
    let found = discover(&io, "codex", Some("/fixture/bin/codex"), home, &env)
        .await
        .unwrap();
    assert_eq!(found.catalog["defaultLabel"], "Cached");
    assert_eq!(found.catalog["defaultEffort"], "high");
    assert_eq!(
        io.probes.lock().unwrap()[0],
        Probe {
            bin: "/fixture/bin/codex".into(),
            args: vec!["debug".into(), "models".into()],
            timeout_ms: 30_000,
            max_stdout_bytes: 16 * 1024 * 1024,
            stdin_null: false
        }
    );
    discover(&io, "antigravity", Some("/fixture/bin/agy"), home, &env)
        .await
        .unwrap();
    assert!(io.probes.lock().unwrap()[1].stdin_null);
    assert_eq!(io.probes.lock().unwrap()[1].max_stdout_bytes, 1024 * 1024);
    let before = io.probes.lock().unwrap().len();
    assert_eq!(
        discover(&io, "orcacode", None, home, &env)
            .await
            .unwrap()
            .catalog,
        empty("orcacode")
    );
    assert_eq!(io.probes.lock().unwrap().len(), before);
    assert!(discover(&io, "claude", None, home, &env).await.is_err());
    assert_eq!(
        io.claude.lock().unwrap()[0],
        ClaudeProbe {
            bin: None,
            cwd: home.into(),
            timeout_ms: 45_000,
            setting_sources: vec![],
            strict_mcp_config: true,
            permission_mode: "default"
        }
    );
    let mut catalogs = Catalogs::default();
    let initial = catalogs.models.clone();
    assert!(catalogs.complete("claude", Err("timeout".into())).is_none());
    assert_eq!(catalogs.models, initial);
    let event = catalogs.complete("codex", Ok(found.catalog)).unwrap();
    assert_eq!(event["type"], "models");
    assert_eq!(event["models"]["claude"], initial["claude"]);
    assert_eq!(
        catalogs.pending(&json!({"claude":{"available":false},"codex":{"available":true}})),
        vec!["codex"]
    );
    let mut windows = ContextWindows::default();
    windows.apply(&[json!(["m", 100]), json!(["p::m", 200])]);
    assert_eq!(windows.get("m", Some("p")), Some(&json!(200)));
    assert_eq!(windows.get("m", Some("other")), Some(&json!(100)));
    assert_eq!(
        orca_config_dir(
            home,
            &HashMap::from([
                ("ORCA_CONFIG_DIR".into(), " ".into()),
                ("XDG_CONFIG_HOME".into(), "/fixture/xdg".into())
            ])
        ),
        Path::new("/fixture/xdg/orcacode")
    );
    assert_eq!(
        codex_config_value("\n model = \"\"\n[table]\nmodel = \"ignored\"", "model"),
        Some("".into())
    );
    assert_eq!(
        codex_config_value(
            "model_reasoning_effort = \"high\"\n[table]\nmodel = \"ignored\"",
            "model"
        ),
        None
    );
}

#[test]
fn route_matching_follows_the_configured_express_router() {
    for case in cases()["routes"]["matching"].as_array().unwrap() {
        let request: routes::Request = serde_json::from_value(case["request"].clone()).unwrap();
        let actual = match routes::route(&request) {
            Ok(None) => Value::Null,
            Ok(Some(plan)) => json!({"calls":plan.calls}),
            Err(error) => serde_json::to_value(error).unwrap(),
        };
        // The aliases dropped at R14 (ACH-579) match no route here, whatever TypeScript recorded.
        let expected = if routes::dropped_at_r14(&request.method, &request.path) { Value::Null } else { case["expected"].clone() };
        assert_eq!(actual, expected, "request {}", case["request"]);
    }
}

#[test]
fn claude_host_requests_and_replies_match_typescript() {
    use models::*;
    for case in cases()["claudeHost"].as_array().unwrap() {
        let probe = ClaudeProbe { bin: Some("/bin/claude".into()), cwd: "/fixture".into(),
            timeout_ms: 45_000, setting_sources: vec![], strict_mcp_config: true, permission_mode: "default" };
        let env = serde_json::from_value(case["env"].clone()).unwrap();
        assert_eq!(claude_host_query(&probe, &env), case["requests"][0]["query"]);
        assert_eq!(case["deadlines"], json!([probe.timeout_ms]));
        let actual = match claude_host_models(&case["answer"]) {
            Ok(rows) => json!({"catalog":claude(&rows, &json!({}))}),
            Err(error) => json!({"error":error}),
        };
        assert_eq!(actual, case["expected"]);
    }
    assert_eq!(claude(&[], &json!({})), cases()["claudeHostFallback"]);
}

/// ACH-310 B1: scrub_process_env takes the overrides out of this process's own environment, so nothing
/// it starts inherits them, and leaves the rest. Run in a child copy of this test binary: changing the
/// environment of the test process itself would race the other tests.
#[test]
fn scrubbing_removes_the_overrides_from_this_process() {
    if std::env::var_os("PODCODE_SCRUB_GRANDCHILD").is_some() {
        for name in boot::script_override_names() {
            assert!(std::env::var_os(&name).is_none(), "{name} reached the child");
        }
        assert_eq!(std::env::var("PODCODE_HOME").unwrap(), "/sandbox/home");
        assert_eq!(std::env::var("PODCODE_TOKEN").unwrap(), "kept");
        return;
    }
    if std::env::var_os("PODCODE_SCRUB_CHILD").is_some() {
        let removed = boot::scrub_process_env();
        // ACH-279: a real second child must receive the app settings and no path overrides.
        let next = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["scrubbing_removes_the_overrides_from_this_process", "--test-threads=1"])
            .env_remove("PODCODE_SCRUB_CHILD")
            .env("PODCODE_SCRUB_GRANDCHILD", "1")
            .status().unwrap();
        assert!(next.success());
        println!("removed={removed:?} prev={:?} build={:?} keep={:?}", std::env::var_os("PODCODE_PREV"), std::env::var_os("AGENTSCODE_NEW_BUILD"), std::env::var_os("KEEP_ME"));
        return;
    }
    let out = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["scrubbing_removes_the_overrides_from_this_process", "--nocapture", "--test-threads=1"])
        .envs(boot::script_override_names().map(|name| (name, "override")))
        .env("PODCODE_HOME", "/sandbox/home")
        .env("PODCODE_TOKEN", "kept")
        .env("PODCODE_SCRUB_CHILD", "1")
        .env("PODCODE_PREV", "/the/real/previous.app")
        .env("AGENTSCODE_NEW_BUILD", "/the/real/build")
        .env("KEEP_ME", "kept")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(out.status.success(), "{stdout}");
    let expected: Vec<_> = boot::script_override_names().collect();
    assert!(stdout.contains(&format!(r#"removed={expected:?} prev=None build=None keep=Some("kept")"#)), "{stdout}");
}
