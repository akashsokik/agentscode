use super::*;

// Recorded from the original tests/externalRunner.test.ts CodexRunner with the
// same turn.ndjson, task, cwd placeholder and per-turn id normalization.
#[tokio::test]
async fn recorded_codex_hooks_and_arguments() {
    let expected: Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/r14-reference/ach560-codex.json"
    ))
    .unwrap();
    let dir = scratch("ach560-hooks");
    let record = dir.join("record.json");
    let mut host = Host::start().await;
    let mut spec = turn("turn.ndjson", &record, &dir, None);
    spec["turn"]["model"] = json!("");
    spec["turn"]["prompt"] = json!("INSTRUCTIONS\n\n---\n\nPREPARED Fix the watcher.");
    spec["turn"]["mcpServers"] = json!([]);
    spec["turn"]
        .as_object_mut()
        .unwrap()
        .remove("previousThreadUsage");
    host.send(spec).await;
    let frames = host.until_turn_end().await;
    drop(host.stdin);
    assert!(timeout(Duration::from_secs(10), host.child.wait())
        .await
        .unwrap()
        .unwrap()
        .success());
    let key = regex::Regex::new("^[0-9a-f]{8}-").unwrap();
    // The host emits the wire hooks. The provider supplies start, pending and
    // ready, checked separately by handshake_turn_spec_and_hook_order.
    let mut calls = vec![json!(["turnStart", null])];
    for frame in frames {
        assert_eq!(frame["runner"], "a1");
        calls.push(match frame["t"].as_str().unwrap() {
            "processStarted" => {
                assert!(frame["pid"].is_number());
                json!(["processStarted", "number", frame["longLived"]])
            }
            "session" => json!(["session", frame["id"]]),
            "activity" => json!(["activity", frame["text"]]),
            "entry" => {
                let mut entry = frame["entry"].clone();
                entry["id"] = json!(key.replace(entry["id"].as_str().unwrap(), "KEY-"));
                json!(["entry", entry])
            }
            "touched" => {
                let paths: Vec<_> = frame["paths"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|path| {
                        let path = PathBuf::from(path.as_str().unwrap());
                        match path.strip_prefix(&dir) {
                            Ok(relative) => {
                                format!("<CWD>/{}", relative.to_string_lossy().replace('\\', "/"))
                            }
                            // Outside the folder: as the recording has it, without Windows' drive (ACH-602).
                            Err(_) => {
                                let text = path.to_string_lossy().replace('\\', "/");
                                if text.as_bytes().get(1) == Some(&b':') { text[2..].to_string() } else { text }
                            }
                        }
                    })
                    .collect();
                json!(["touched", paths])
            }
            "turnEnd" => {
                let mut result = frame["result"].clone();
                result["pending"] = json!(0);
                json!(["turnEnd", result])
            }
            other => panic!("unexpected host message {other}"),
        });
    }
    calls.push(json!(["ready"]));
    assert_eq!(json!(calls), expected["calls"]);
    let actual: Value = serde_json::from_slice(&std::fs::read(record).unwrap()).unwrap();
    assert_eq!(actual["args"], expected["args"]);
    std::fs::remove_dir_all(dir).unwrap();
}
