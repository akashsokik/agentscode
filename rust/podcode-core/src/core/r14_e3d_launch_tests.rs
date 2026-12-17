//! ACH-543: native replacement for commsMcpConfig's launch contract.
use super::*;
#[test]
fn token_and_endpoint_are_environment_only() {
    let dir = tempfile::tempdir().unwrap();
    let launch = mcp_launch(dir.path(), Some(4321));
    let config = launch.servers(Some("tok"), "dev", None);
    assert_eq!(config[0]["env"]["PODCODE_TOKEN"], "tok");
    assert!(regex::Regex::new(r"^http://127\.0\.0\.1:\d+/api/comms$")
        .unwrap()
        .is_match(config[0]["env"]["PODCODE_TOOLS_URL"].as_str().unwrap()));
    // The old assertion ended in mcp.ts. ACH-514 intentionally replaced the TS launcher.
    assert_eq!(
        Path::new(config[0]["command"].as_str().unwrap())
            .file_name()
            .unwrap(),
        if cfg!(windows) {
            "podcode-mcp.exe"
        } else {
            "podcode-mcp"
        }
    );
    assert_eq!(config[0]["args"], json!([]));
    assert!(!config[0]["command"].as_str().unwrap().contains("tok"));
}

#[test]
fn worktree_git_directory_and_token_reach_the_codex_adapter() {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let (back, _back_rx) = mpsc::unbounded_channel();
    let mut provider = Provider::new("a1", 1, "/w", None, "codex");
    provider.host = Some(HostProc {
        pid: None,
        id: 7,
        stdin: tx,
        stderr: Default::default(),
    });
    let cx = TurnContext {
        agent: json!({"id":"a1","engine":"codex","autonomy":"edits","role":"dev","worktree":{"path":"/w","cwd":"/w","branch":"agent/ada","base":"main","baseCommit":"abc","repoRoot":"/r","gitDir":"/r/.git"}}),
        bin: Some("codex".into()),
        cwd: "/w".into(),
        env: vec![],
        token: Some("secret-token".into()),
        mcp: McpLaunch {
            command: "podcode-mcp".into(),
            args: vec![],
            env: vec![],
            tools_url: "http://127.0.0.1:4321/api/comms".into(),
            unavailable: None,
        },
        instructions: String::new(),
        prepared: "Hi.".into(),
        directories: vec![],
        orcacode_windows: json!({}),
        claude: None,
    };
    provider.send(
        Input {
            text: "Hi.".into(),
            ..Default::default()
        },
        &cx,
        &back,
        &mut vec![],
    );
    let message: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
    assert_eq!(message["turn"]["writableRoots"], json!(["/r/.git"]));
    assert_eq!(message["turn"]["mcpServers"][0]["name"], COMMS_SERVER);
    assert_eq!(
        message["turn"]["mcpServers"][0]["env"]["PODCODE_TOKEN"],
        "secret-token"
    );
}

#[path = "ach560_external.rs"]
mod ach560_external;
