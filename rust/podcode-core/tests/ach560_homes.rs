//! ACH-560. Exercise the persisted files at the next reader, including same-size edits.
use podcode_core::{
    dreams::{
        homes::{reserved_home_file, AgentHomes},
        profile::ProfileStore,
        Agent, Runtime,
    },
    refs::{
        writer::{NoteInput, RefsWriter},
        Reader,
    },
    turns::claude_policy::own_file_problem,
};
use serde_json::json;
use std::{
    fs,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

#[derive(Default)]
struct Clock(AtomicUsize);
impl Runtime for Clock {
    fn now(&self) -> i64 {
        1_796_489_000_000
    }
    fn uuid(&self) -> String {
        format!(
            "{:08x}-0000-4000-8000-000000000000",
            self.0.fetch_add(1, Ordering::Relaxed) + 1
        )
    }
}
fn fixture() -> (tempfile::TempDir, AgentHomes, Agent) {
    let dir = tempfile::tempdir().unwrap();
    let homes = AgentHomes::new(dir.path().join("agents"), Arc::new(Clock::default()));
    (
        dir,
        homes,
        Agent {
            id: "k1".into(),
            name: "Kit".into(),
            instructions: "Be brief.".into(),
        },
    )
}
#[test]
fn replacement_same_size_and_atomic_soul_edits_are_seen_immediately() {
    let (_dir, homes, a) = fixture();
    let home = homes.ensure(&a).unwrap();
    let soul = home.join("soul.md");
    assert_eq!(homes.workspace(&a).unwrap(), home.join("workspace"));
    for _ in 0..2 {
        assert_eq!(homes.read_soul(&a).unwrap(), "Be brief.");
    }
    fs::write(&soul, "Be thorough.\n").unwrap();
    assert_eq!(homes.read_soul(&a).unwrap(), "Be thorough.");
    homes.write_soul(&a, "Be kind.").unwrap();
    assert_eq!(homes.read_soul(&a).unwrap(), "Be kind.");
    fs::write(home.join("new"), "three\n").unwrap();
    fs::rename(home.join("new"), &soul).unwrap();
    assert_eq!(homes.read_soul(&a).unwrap(), "three");
    let stamp = fs::metadata(&soul).unwrap().modified().unwrap();
    fs::write(&soul, "THREE\n").unwrap();
    fs::File::options()
        .write(true)
        .open(&soul)
        .unwrap()
        .set_modified(stamp)
        .unwrap();
    for _ in 0..2 {
        assert_eq!(homes.read_soul(&a).unwrap(), "THREE");
    }
    assert!(homes.path("../outside").is_err());
}
#[test]
fn memory_is_detached_and_writes_survive_a_new_reader() {
    let (dir, homes, a) = fixture();
    assert!(homes.memory(&a).unwrap().is_empty());
    let first = "The build runs on port 4320.";
    let second = "Tests run through heavy.mjs.";
    let remember = |text: &str| {
        homes
            .remember(&a, &json!(text), &json!("Found it."), None)
            .unwrap()
    };
    let entry = remember(first);
    assert!(entry.added);
    let mut copy = homes.memory(&a).unwrap();
    copy[0].text.clear();
    copy.clear();
    assert_eq!(homes.memory(&a).unwrap(), vec![entry.entry.clone()]);
    let duplicate = remember(first);
    assert!(!duplicate.added);
    assert_eq!(duplicate.entry.id, entry.entry.id);
    let more = remember(second);
    let fresh = AgentHomes::new(dir.path().join("agents"), Arc::new(Clock::default()));
    assert_eq!(
        fresh.memory(&a).unwrap(),
        vec![entry.entry.clone(), more.entry.clone()]
    );
    assert_eq!(
        homes
            .update(&a, &entry.entry.id, &json!(second), None, None)
            .unwrap_err()
            .status,
        409
    );
    homes.forget(&a, &entry.entry.id).unwrap();
    assert_eq!(fresh.memory(&a).unwrap(), vec![more.entry]);
    assert_eq!(homes.forget(&a, &entry.entry.id).unwrap_err().status, 404);
}
#[test]
fn rejects_credential_text_and_reasons_without_writing() {
    let (_dir, homes, a) = fixture();
    for secret in [
        "The deploy key is sk-ant-api03-AbCdEfGhIjKlMnOpQrStUvWxYz012345",
        "Use ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 for the CI",
        "password: hunter2hunter2",
        "AWS key AKIAIOSFODNN7EXAMPLE",
        "connect to postgres://admin:s3cretpw@db.internal/app",
    ] {
        for (text, reason) in [
            (secret, "Found it."),
            ("Use the deployment script.", secret),
        ] {
            let err = homes
                .remember(&a, &json!(text), &json!(reason), None)
                .unwrap_err();
            assert_eq!(err.status, 400);
            assert!(!err.message.contains(secret));
            assert!(homes.memory(&a).unwrap().is_empty());
        }
    }
}
#[test]
#[cfg_attr(windows, ignore = "ACH-602: the home write guard reads paths as POSIX and does not deny on Windows")]
fn write_guard_normalizes_paths_but_preserves_workspaces() {
    let (_dir, homes, a) = fixture();
    let home = homes.ensure(&a).unwrap();
    let work = homes.workspace(&a).unwrap();
    let denied = |tool: &str, file: &str| {
        own_file_problem(
            home.to_str(),
            work.to_str().unwrap(),
            tool,
            &json!({"file_path":file}),
        )
    };
    for reserved in [
        "soul.md",
        "SOUL.MD",
        "memory.md",
        "history/memory-x.md",
        "dreams.jsonl",
        ".prompt.json",
    ] {
        assert!(reserved_home_file(reserved));
        assert!(denied("Write", home.join(reserved).to_str().unwrap())
            .unwrap()
            .contains("only PodCode and the user edit"));
    }
    assert!(denied("Edit", "../memory.md").is_some());
    assert!(denied("MultiEdit", "../history/memory-x.md").is_some());
    assert!(denied("Read", "../soul.md").is_none());
    assert!(own_file_problem(
        None,
        work.to_str().unwrap(),
        "Write",
        &json!({"file_path":"../soul.md"})
    )
    .is_none());
    for safe in [
        "report.md",
        "notes.ipynb",
        "scratch/a.txt",
        "soul-notes.md",
        "workspace/x.md",
    ] {
        assert!(!reserved_home_file(safe));
        assert!(denied("Write", home.join(safe).to_str().unwrap()).is_none());
    }
    assert!(denied("Write", "draft.md").is_none());
    assert!(denied("Write", "/tmp/elsewhere.md").is_none());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(home.join("soul.md"), work.join("link.md")).unwrap();
        assert!(denied("Write", "link.md").is_some());
    }
}
#[tokio::test]
async fn profile_and_ref_readers_see_external_and_internal_edits() {
    let dir = tempfile::tempdir().unwrap();
    let profile = ProfileStore::new(dir.path().to_owned(), Arc::new(Clock::default()));
    profile
        .add(
            &json!("Prefers short replies."),
            &json!("They said so."),
            Default::default(),
        )
        .unwrap();
    let user = dir.path().join("user.md");
    let mut body = fs::read_to_string(&user).unwrap();
    body.push_str("\n## 0123abcd (2026-12-05T17:00:00Z)\nLikes flat UIs.\nWhy: Said so.\n");
    fs::write(user, body).unwrap();
    assert!(profile
        .entries()
        .iter()
        .any(|e| e.text == "Likes flat UIs."));
    profile
        .add(&json!("Works late."), &json!("Seen."), Default::default())
        .unwrap();
    assert!(profile.entries().iter().any(|e| e.text == "Works late."));
    let root = dir.path().join("projects");
    let refs = RefsWriter::new(&root);
    for (title, id) in [("First", "ACM-N1"), ("Second", "ACM-N2")] {
        let note = NoteInput {
            title: Some(json!(title)),
            body: Some(json!(format!("{title}, in full."))),
            author: Some(json!("Cy")),
            added_by: "Cy".into(),
            ..Default::default()
        };
        assert_eq!(refs.add_note("ACM", &note).await.unwrap().id, id);
        let reader = Reader::load(&root, &[]).unwrap();
        assert!(reader.get(id).is_some());
        assert!(reader.get("ACM-N1").is_some());
        assert!(reader.get("ACM-D1").is_none());
    }
}

// Original secret and non-secret vectors from agentHome, including references
// that share the prefix of an actual credential.
#[test]
fn round_trip_markup_and_distinguish_references_from_secrets() {
    use podcode_core::dreams::homes::{looks_secret, parse_memory, render_memory, Entry};
    let entries = vec![
        Entry::new(
            "0a1b2c3d".into(),
            "# not a heading".into(),
            String::new(),
            1793898000000,
            None,
        ),
        Entry::new(
            "1a2b3c4d".into(),
            "Why: this is the text, not the reason".into(),
            "Edge case.".into(),
            1793898060000,
            None,
        ),
        Entry::new(
            "2a3b4c5d".into(),
            "\\backslash first".into(),
            String::new(),
            1793898120000,
            None,
        ),
    ];
    assert_eq!(parse_memory(&render_memory("Ada", &entries)), entries);
    for text in [
        "Staging uses Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0Lz as its key",
        "DB_PASSWORD=hunter2hunter2",
        "OPENAI_API_KEY=abcdef123456",
        "MY_SERVICE_TOKEN: 8f7e6d5c4b3a",
        "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        "export GITHUB_TOKEN=\"0123456789abcdef\"",
        "clientSecret: q8w7e6r5t4y3",
        "The db password is hunter2hunter2",
        "AWS secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        "DB_PASSWORD=.hunter2hunter2",
        "DB_PASSWORD=/hunter2hunter2",
        "DB_PASSWORD=~hunter2hunter2",
        "API_KEY={abc123def456}",
        "API_KEY=<abc123def456>",
        "API_KEY=%abc123def%x",
        "password: the-real-pass-9921",
        "DB_PASSWORD=$ecr3t@pass",
        "password: keychain42pass",
        "-----BEGIN OPENSSH PRIVATE KEY-----",
    ] {
        assert!(looks_secret(text), "{text}");
    }
    for text in [
        "Use the staging database for migrations.",
        "The file is src/components/AgentPicker.tsx",
        "Branch feat/channelImagePasteV2WithComposerTray holds the composer work",
        "pwd: /Users/u/Workspace/fun-projects/agent-comms-harness is the main checkout",
        "Use useComposerImagesWithUploaderAndKey2 for both composers",
        "token = process.env.GITHUB_TOKEN in scripts/release.ts",
        "api_key: process.env.OPENAI_API_KEY",
        "DB_PASSWORD=$DB_PASSWORD in the compose file",
        "DB_PASSWORD=${DB_PASSWORD}",
        "token = os.environ['GITHUB_TOKEN']",
        "secret: ${{ secrets.NPM_TOKEN }} in the workflow",
        "password: see 1Password item \"PodCode GitHub\"",
        "The token budget is 4000 tokens; max_tokens: 4096",
        "Test fixture MyComponentWithVeryLongName2Test3Case4Props is fine",
        "The password is stored in the macOS keychain",
        "DB_PASSWORD=%DB_PASSWORD%",
        "API_KEY={{ api_key }}",
        "OPENAI_API_KEY=<your-key>",
        "token: op://vault/item/field",
        "API_KEY=~/.secrets/key",
        "token_file: /etc/app/token",
        "TOKEN=process.env[\"TOKEN\"]",
        "PASS=os.getenv('PASS')",
        "password: stored in the keychain",
        "password: keychain item PodCode",
        "Base64 image prefix iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk",
    ] {
        assert!(!looks_secret(text), "{text}");
    }
}

#[test]
fn over_limit_memory_allows_only_shortening_and_preserves_merge_identity() {
    use podcode_core::dreams::homes::{render_memory, Entry, MEMORY_LIMIT};
    let (_dir, homes, a) = fixture();
    let home = homes.ensure(&a).unwrap();
    let big: Vec<_> = (0..40)
        .map(|i| {
            Entry::new(
                format!("{:08x}", 0x20000000 + i),
                format!("Hand-written fact {i}: {}", "context ".repeat(30).trim()),
                String::new(),
                1000,
                None,
            )
        })
        .collect();
    fs::write(home.join("memory.md"), render_memory(&a.name, &big)).unwrap();
    assert!(homes.memory_text(&a).unwrap().len() > MEMORY_LIMIT);
    let before = homes.memory(&a).unwrap();
    let error = homes
        .remember(&a, &json!("One more."), &json!(""), None)
        .unwrap_err();
    assert!(error.message.contains("Memory is full"));
    let grow = json!(format!("{} and more", big[0].text));
    let error = homes.update(&a, &big[0].id, &grow, None, None).unwrap_err();
    assert!(error.message.contains("too long"), "{}", error.message);
    assert_eq!(homes.memory(&a).unwrap(), before);
    let short = json!("Fact 0, short.");
    assert_eq!(
        homes
            .update(&a, &big[0].id, &short, None, None)
            .unwrap()
            .entry
            .text,
        "Fact 0, short."
    );
    let pair = |i: usize, j: usize| [big[i].id.clone(), big[j].id.clone()];
    let merged = homes
        .merge(
            &a,
            &pair(1, 2),
            &json!("Facts 1 and 2, short."),
            &json!("Same point."),
            Some("dream-x"),
        )
        .unwrap();
    assert_eq!(merged.entry.dream_id.as_deref(), Some("dream-x"));
    let entries = homes.memory(&a).unwrap();
    assert_eq!(entries.len(), 39);
    assert!(!entries.iter().any(|e| pair(1, 2).contains(&e.id)));
    let kept = homes
        .merge(&a, &pair(3, 4), &json!(big[3].text), &json!(""), None)
        .unwrap();
    assert_eq!(kept.entry.id, big[3].id);
    assert_eq!(kept.entry.created_at, 1000);
    let before = homes.memory(&a).unwrap();
    let merge_error = |ids: &[String], text: &serde_json::Value| {
        homes
            .merge(&a, ids, text, &json!(""), None)
            .unwrap_err()
            .status
    };
    assert_eq!(merge_error(&pair(5, 6), &short), 409);
    assert_eq!(
        merge_error(&[big[5].id.clone(), "gone0000".into()], &json!("x")),
        404
    );
    assert_eq!(homes.memory(&a).unwrap(), before);
}

#[test]
fn transcript_rows_describe_remember_and_forget() {
    use podcode_core::describe::{mcp_summary, result_summary, tool_summary, COMMS_SERVER};
    let tool = |name: &str| format!("mcp__{COMMS_SERVER}__{name}");
    let empty = serde_json::Map::new();
    let input = json!({"text":"Tabs, not spaces."});
    let output = json!({"forgot":{"id":"abcd1234","text":"Tabs, not spaces."}}).to_string();
    assert_eq!(
        tool_summary(&tool("remember"), input.as_object().unwrap(), None),
        "Remembered: Tabs, not spaces."
    );
    assert_eq!(
        result_summary(&tool("forget"), &output).as_deref(),
        Some("Forgot: Tabs, not spaces.")
    );
    assert_eq!(
        result_summary(&tool("forget"), "No memory entry with that id."),
        None
    );
    assert_eq!(
        mcp_summary(
            COMMS_SERVER,
            "remember",
            json!({"text":"Use pnpm."}).as_object().unwrap(),
            ""
        ),
        "Remembered: Use pnpm."
    );
    assert_eq!(
        mcp_summary(
            COMMS_SERVER,
            "forget",
            json!({"id":"abcd1234"}).as_object().unwrap(),
            r#"{"forgot":{"text":"Use pnpm."}}"#
        ),
        "Forgot: Use pnpm."
    );
    assert_eq!(mcp_summary("github", "search", &empty, ""), "github.search");
    assert_eq!(
        mcp_summary(COMMS_SERVER, "remember", &empty, ""),
        format!("{COMMS_SERVER}.remember")
    );
}
