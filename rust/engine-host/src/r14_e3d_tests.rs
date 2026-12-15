//! ACH-543: exact engine vectors retired from attachments/contextUsage/engines tests.
use crate::{
    claude, codex,
    protocol::{Image, TurnSpec},
};
use serde_json::{json, Value};

#[test]
fn prompt_size_counts_fresh_and_nullable_cache_fields() {
    assert_eq!(
        claude::prompt_tokens(Some(
            &json!({"input_tokens":12,"cache_creation_input_tokens":3000,"cache_read_input_tokens":40000})
        )),
        43012
    );
    assert_eq!(
        claude::prompt_tokens(Some(
            &json!({"input_tokens":7,"cache_creation_input_tokens":null,"cache_read_input_tokens":null})
        )),
        7
    );
    assert_eq!(claude::prompt_tokens(None), 0);
}

#[test]
fn window_uses_answering_model_then_largest_reader() {
    let usage = json!({"claude-haiku-5-5":{"inputTokens":90000,"contextWindow":200000},"claude-opus-5-5":{"inputTokens":12,"cacheReadInputTokens":40000,"contextWindow":1000000}});
    assert_eq!(
        claude::context_window(Some(&usage), "claude-opus-5-5"),
        Some(1000000)
    );
    assert_eq!(claude::context_window(Some(&usage), "opus"), Some(200000));
    assert_eq!(
        claude::context_window(Some(&json!({})), "claude-opus-5-5"),
        None
    );
    assert_eq!(claude::context_window(None, ""), None);
}

#[test]
fn codex_autonomy_and_stdin() {
    let mut spec = TurnSpec {
        autonomy: "edits".into(),
        ..Default::default()
    };
    assert_eq!(
        codex::codex_args(&spec, &[]),
        [
            "exec",
            "--json",
            "--skip-git-repo-check",
            "-c",
            "sandbox_mode=\"workspace-write\"",
            "-"
        ]
    );
    spec.autonomy = "readonly".into();
    assert!(codex::codex_args(&spec, &[]).contains(&"sandbox_mode=\"read-only\"".into()));
    spec.autonomy = "full".into();
    assert!(codex::codex_args(&spec, &[]).contains(&"sandbox_mode=\"danger-full-access\"".into()));
}

#[test]
fn codex_resume_model_and_effort() {
    let spec = TurnSpec {
        autonomy: "edits".into(),
        session_id: Some("thread-1".into()),
        model: "gpt-5".into(),
        effort: "high".into(),
        ..Default::default()
    };
    let args = codex::codex_args(&spec, &[]);
    assert_eq!(&args[..2], ["exec", "resume"]);
    assert_eq!(&args[args.len() - 2..], ["thread-1", "-"]);
    assert!(args.contains(&"-m".into()) && args.contains(&"gpt-5".into()));
    assert!(args.contains(&"model_reasoning_effort=\"high\"".into()));
}

#[test]
fn codex_mcp_token_and_git_directory_are_per_process() {
    let spec_for = |token: &str| {
        serde_json::from_value::<TurnSpec>(json!({"autonomy":"edits","cwd":"/w","writableRoots":["/r/.git"],"mcpServers":[{"name":"podcode","command":"podcode-mcp","args":[],"env":{"PODCODE_TOKEN":token,"PODCODE_TOOLS_URL":"http://127.0.0.1:4321/api/comms"}}]})).unwrap()
    };
    let args = codex::codex_args(&spec_for("secret-token"), &[]);
    let config = args.iter().find(|s| s.starts_with("mcp_servers.podcode="));
    assert!(config.is_some(), "shared server name");
    let config = config.unwrap();
    assert!(config.contains("PODCODE_TOKEN=\"secret-token\""));
    assert!(args.contains(&"sandbox_workspace_write.writable_roots=[\"/r/.git\"]".into()));
    let second = codex::codex_args(&spec_for("t"), &[]);
    assert_eq!(
        second
            .iter()
            .find(|s| s.starts_with("mcp_servers.podcode="))
            .unwrap(),
        &config.replace("secret-token", "t")
    );
}

#[test]
fn codex_images_precede_positionals() {
    let spec = TurnSpec {
        autonomy: "edits".into(),
        session_id: Some("thread-1".into()),
        ..Default::default()
    };
    let args = codex::codex_args(&spec, &["/tmp/a.png".into(), "/tmp/b.jpg".into()]);
    assert_eq!(
        &args[..5],
        [
            "exec",
            "resume",
            "--json",
            "--image=/tmp/a.png",
            "--image=/tmp/b.jpg"
        ]
    );
    assert!(args[5].starts_with("--"));
    assert_eq!(&args[args.len() - 2..], ["thread-1", "-"]);
}

#[test]
fn claude_images_precede_text_and_omit_empty_text() {
    struct Scratch(std::path::PathBuf);
    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    let dir = Scratch(std::env::temp_dir().join(format!(
        "ach543-{}-{}",
        std::process::id(),
        codex::turn_key()
    )));
    std::fs::create_dir(&dir.0).unwrap();
    let file = dir.0.join("x.png");
    std::fs::write(
        &file,
        [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0],
    )
    .unwrap();
    let image = |file: std::path::PathBuf| Image {
        path: file.to_string_lossy().into_owned(),
        media_type: "image/png".into(),
    };
    let types = |v: Value| {
        v.as_array()
            .unwrap()
            .iter()
            .map(|b| b["type"].as_str().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    assert_eq!(claude::user_content("hi", &[]), json!("hi"));
    assert_eq!(
        types(claude::user_content(
            "What is this?",
            &[image(file.clone())]
        )),
        ["image", "text"]
    );
    assert_eq!(types(claude::user_content("", &[image(file)])), ["image"]);
    let gone = claude::user_content("hi", &[image(dir.0.join("missing.png"))]);
    assert!(gone[0]["text"]
        .as_str()
        .unwrap()
        .contains("could not be read"));
}
