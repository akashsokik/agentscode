use super::*;
use super::{digest::*, dream::*, homes::AgentHomes, profile::ProfileStore, records::*};
use serde_json::json;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};
struct Fixed(AtomicUsize);
impl Runtime for Fixed {
    fn now(&self) -> i64 {
        1762346533123
    }
    fn uuid(&self) -> String {
        format!(
            "{:08x}-0000-4000-8000-000000000000",
            self.0.fetch_add(1, Ordering::SeqCst) + 1
        )
    }
}
fn fixture() -> Value {
    serde_json::from_str(include_str!("../../testdata/dreams/services.json")).unwrap()
}
/// The root as it appears inside a JSON string: a Windows path's backslashes are escaped there.
fn json_path(root: &Path) -> String {
    let quoted = serde_json::to_string(root.to_str().unwrap()).unwrap();
    quoted[1..quoted.len() - 1].to_string()
}
/// Paths under the scratch root as the Unix oracle wrote them: `<ROOT>`, and on Windows `/` for each
/// separator (an escaped backslash in the JSON text) (ACH-372). On Unix only the root is replaced.
fn normalized(value: Value, root: &Path) -> Value {
    let mut text = serde_json::to_string(&value).unwrap().replace(&json_path(root), "<ROOT>");
    if cfg!(windows) {
        text = text.replace("\\\\", "/");
    }
    serde_json::from_str(&text).unwrap()
}
#[test]
fn ts_digest_parser_soul_and_session_oracle() {
    let f = fixture();
    let entries = array(&f["entries"]);
    for c in array(&f["digestCases"]) {
        assert_eq!(
            build_digest(entries, &c["cursor"], c["limit"].as_u64().unwrap() as usize),
            c["digest"]
        );
    }
    for c in array(&f["approvals"]) {
        assert_eq!(json!(is_approval(text(c, "text"))), c["approval"], "{c}");
        assert_eq!(json!(is_correction(text(c, "text"))), c["correction"]);
    }
    for c in array(&f["replies"]) {
        match apply::parse_reply(text(c, "text")) {
            Ok(v) => assert_eq!(v, c["value"]),
            Err(e) => assert_eq!(e.message, c["error"]),
        }
    }
    for c in array(&f["soulCases"]) {
        assert_eq!(
            apply::soul_change(text(c, "before"), text(c, "after")),
            c["change"].as_f64().unwrap()
        );
        assert_eq!(
            json!(apply::soul_problem(
                text(c, "before"),
                text(c, "after"),
                &c["evidence"],
                &f["digestCases"][0]["digest"]
            )),
            c["problem"]
        );
    }
    assert_eq!(json!(session_counts(entries)), f["sessions"]);
}
struct FakeModel {
    reply: Value,
    calls: AtomicUsize,
    prompt: std::sync::Mutex<String>,
}
impl Model for FakeModel {
    fn run<'a>(
        &'a self,
        r: ModelRequest<'a>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<ModelResult>> + Send + 'a>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        *self.prompt.lock().unwrap() = r.prompt;
        Box::pin(async {
            Ok(ModelResult {
                text: serde_json::to_string(&self.reply).unwrap(),
                tokens: Some(23),
                cost_usd: Some(0.001),
            })
        })
    }
}
fn files(dir: &Path) -> Value {
    fn walk(root: &Path, dir: &Path, out: &mut serde_json::Map<String, Value>) {
        let mut entries = fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap())
            .collect::<Vec<_>>();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            if e.file_type().unwrap().is_dir() {
                walk(root, &e.path(), out);
            } else {
                // Keys as the Unix oracle wrote them: `/`-separated on Windows too (ACH-372).
                let key = e.path().strip_prefix(root).unwrap().to_string_lossy().into_owned();
                let key = if cfg!(windows) { key.replace('\\', "/") } else { key };
                out.insert(key, read(&e.path()).into());
            }
        }
    }
    let mut out = serde_json::Map::new();
    walk(dir, dir, &mut out);
    Value::Object(out)
}
#[tokio::test]
async fn ts_model_pass_and_written_file_oracle() {
    let f = fixture();
    let agent: Agent = serde_json::from_value(f["agent"].clone()).unwrap();
    for c in array(&f["runCases"]) {
        let dir = tempfile::tempdir().unwrap();
        let rt = Arc::new(Fixed(AtomicUsize::new(0)));
        let homes = AgentHomes::new(dir.path().join("agents"), rt.clone());
        let profile = ProfileStore::new(dir.path().into(), rt);
        let model = FakeModel {
            reply: c["reply"].clone(),
            calls: AtomicUsize::new(0),
            prompt: std::sync::Mutex::new(String::new()),
        };
        let out = dream(&Options {
            homes: &homes,
            agent: &agent,
            entries: array(&c["entries"]),
            model: &model,
            reason: "manual",
            state: &json!({"turnsSince":0}),
            still_there: &|| true,
            profile: Some(&profile),
            timeout: std::time::Duration::from_secs(3),
        })
        .await
        .unwrap()
        .unwrap();
        let mut actual = json!({"record":out.record,"digest":out.digest});
        if let Some(applied) = out.applied {
            actual["applied"] = json!(applied);
        }
        if let Some(p) = out.proposal {
            actual["proposal"] = p;
        }
        actual["memoryHash"] = out.memory_hash.into();
        assert_eq!(actual, c["outcome"], "case {}", c["name"]);
        assert_eq!(*model.prompt.lock().unwrap(), c["prompt"], "{}", c["name"]);
        assert_eq!(
            model.calls.load(Ordering::SeqCst) as u64,
            c["calls"].as_u64().unwrap()
        );
        assert_eq!(files(dir.path()), c["files"], "{}", c["name"]);
    }
}
struct WalkHost {
    root: PathBuf,
}
impl walkthroughs::Host for WalkHost {
    fn root_of(&self, _: &Path) -> Option<walkthroughs::StepRoot> {
        Some(walkthroughs::StepRoot {
            root: self.root.clone(),
            open: json!({"kind":"workspace","agentId":"agent-a"}),
            project_id: Value::Null,
        })
    }
    fn diff(&self, _: &Path, _: &str) -> Result<String> {
        Ok("diff --git a/a b/a\n".into())
    }
    fn head(&self, _: &Path) -> (Option<String>, Option<String>) {
        (None, None)
    }
}
struct NoGit;
impl archive::Git for NoGit {
    fn run(&self, _: &[String], _: &Path) -> Result<String> {
        Err(Error::new(500, "unexpected git"))
    }
}
#[test]
fn ts_attachments_walkthrough_archive_and_produced_oracle() {
    let f = fixture();
    let root = tempfile::tempdir().unwrap();
    let rt = Arc::new(Fixed(AtomicUsize::new(0)));
    let store = attachments::Attachments {
        root: root.path().join("attachments"),
        runtime: rt,
    };
    let bytes = array(&f["attachment"]["bytes"])
        .iter()
        .map(|n| n.as_u64().unwrap() as u8)
        .collect::<Vec<_>>();
    let saved = store
        .save("agent-a", &bytes, &json!("C%3A%5Cfolder%5Cshot%00.png"))
        .unwrap();
    assert_eq!(json!(saved), f["attachment"]["saved"]);
    let resolved = store
        .resolve("agent-a", &json!([{"id":saved.id,"name":"copy.png"}]))
        .unwrap();
    assert_eq!(
        normalized(json!(resolved), root.path()),
        f["attachment"]["resolved"]
    );
    assert_eq!(
        normalized(
            json!(store.adopt("other", &resolved[0]).unwrap()),
            root.path()
        ),
        f["attachment"]["adopted"]
    );
    for c in array(&f["images"]) {
        let bytes = array(&c["bytes"])
            .iter()
            .map(|n| n.as_u64().unwrap() as u8)
            .collect::<Vec<_>>();
        assert_eq!(json!(attachments::sniff_image(&bytes)), c["type"]);
    }
    let wd = root.path().join("walk");
    fs::create_dir_all(&wd).unwrap();
    fs::write(wd.join("example.ts"), "first\nsecond\nthird\n").unwrap();
    fs::write(wd.join("image.png"), &bytes).unwrap();
    let host = WalkHost {
        root: fs::canonicalize(&wd).unwrap(),
    };
    let dir = wd.join("walkthroughs");
    let ctx = walkthroughs::Context {
        agent_id: "agent-a",
        agent_name: "Ada",
        dir: &dir,
        cwd: &wd,
        home: None,
        fallback: json!({"projectId":null,"root":null,"branch":null}),
        host: &host,
    };
    let w = walkthroughs::create(
        &ctx,
        &f["walkInput"],
        f["now"].as_i64().unwrap(),
        text(&f["walkthrough"], "id"),
    )
    .unwrap();
    assert_eq!(w, f["walkthrough"]);
    assert_eq!(walkthroughs::markdown(&w), f["walkMarkdown"]);
    assert_eq!(
        read(&dir.join(text(&w, "id")).join("walkthrough.json")),
        f["walkJson"]
    );
    let home = root.path().join("archive-home");
    fs::create_dir_all(&home).unwrap();
    fs::write(home.join("memory.md"), "Remember this.\n").unwrap();
    let transcript = root.path().join("transcript.jsonl");
    fs::write(&transcript, "{\"kind\":\"user\"}\n").unwrap();
    let archive_root = root.path().join("archive");
    let a=archive::archive(&archive::Input{home:&home,archive_root:&archive_root,agent:json!({"id":"agent-a","name":"Åda & résumé","role":"dev","engine":"claude","projectId":null}),transcript:Some(&transcript),extras:&[],now:f["now"].as_i64().unwrap(),git:&NoGit,moves:&archive::Filesystem}).unwrap().unwrap();
    assert_eq!(normalized(a.clone(), root.path()), f["archive"]);
    assert_eq!(
        read(&PathBuf::from(text(&a, "dir")).join(".archived.json")),
        f["archiveMeta"]
    );
    assert!(!home.exists());
    assert!(transcript.exists());
    for c in array(&f["slugs"]) {
        assert_eq!(archive::slug(text(c, "name")), c["slug"]);
    }
    let produced = produced::agent_produced(&produced::Input {
        agent: &f["producedAgent"],
        home: None,
        messages: array(&f["messages"]),
        walkthroughs: &[w],
        git: &NoGit,
        now: f["now"].as_i64().unwrap(),
        cache: None,
        fresh: false,
    });
    assert_eq!(produced, f["produced"]);
}

#[test]
fn ts_record_stats_and_git_produced_oracle() {
    let f = fixture();
    for case in array(&f["recordCases"]) {
        assert_eq!(render_dream(&case["record"]), case["markdown"]);
        assert_eq!(dream_line(&case["record"]), case["line"]);
    }
    for case in array(&f["statsCases"]) {
        assert_eq!(
            stats(
                array(&case["records"]),
                array(&case["reverts"]),
                array(&case["sessions"])
            ),
            case["stats"]
        );
    }
    struct GitReplies(Value);
    impl archive::Git for GitReplies {
        fn run(&self, args: &[String], _: &Path) -> Result<String> {
            self.0[args.join(" ")]
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| Error::new(500, "unknown Git command"))
        }
    }
    let root = tempfile::tempdir().unwrap();
    let folder = root.path().join("produced");
    fs::create_dir(&folder).unwrap();
    fs::write(folder.join("new.txt"), "one\ntwo").unwrap();
    fs::write(folder.join("binary"), [0, 10, 10]).unwrap();
    let git = GitReplies(f["gitReplies"].clone());
    for case in array(&f["producedCases"]) {
        let agent: Value = serde_json::from_str(
            &case["agent"]
                .to_string()
                .replace("<ROOT>", &json_path(root.path())),
        )
        .unwrap();
        let cache = produced::ProducedCache::default();
        for (i, (offset, fresh)) in [(0, false), (1, false), (2, true), (60002, false)]
            .into_iter()
            .enumerate()
        {
            let actual = produced::agent_produced(&produced::Input {
                agent: &agent,
                home: None,
                messages: &[],
                walkthroughs: &[],
                git: &git,
                now: f["now"].as_i64().unwrap() + offset,
                cache: Some(&cache),
                fresh,
            });
            assert_eq!(normalized(actual, root.path()), case["outputs"][i]);
        }
    }
}
