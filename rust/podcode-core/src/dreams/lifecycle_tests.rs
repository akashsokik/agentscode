use super::*;
use super::{digest::*, dream::*, dreamer::*, homes::*, profile::*, records::*};
use serde_json::json;
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc, Mutex,
};
struct Clock {
    now: i64,
    seq: AtomicUsize,
}
impl Runtime for Clock {
    fn now(&self) -> i64 {
        self.now
    }
    fn uuid(&self) -> String {
        format!(
            "{:08x}-0000-4000-8000-000000000000",
            self.seq.fetch_add(1, Ordering::SeqCst) + 1
        )
    }
}
struct ModelStub {
    prompts: Mutex<Vec<String>>,
    cwd: Mutex<Option<PathBuf>>,
    usage: Option<(u64, f64)>,
    release: tokio::sync::Notify,
    reply: Mutex<Result<String>>,
    pending: AtomicBool,
    entered: tokio::sync::Notify,
}
impl Model for ModelStub {
    fn run<'a>(
        &'a self,
        request: ModelRequest<'a>,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<ModelResult>> + Send + 'a>> {
        Box::pin(async move {
            self.prompts.lock().unwrap().push(request.prompt);
            *self.cwd.lock().unwrap() = Some(request.cwd);
            self.entered.notify_one();
            if self.pending.load(Ordering::SeqCst) {
                self.release.notified().await;
            }
            self.reply.lock().unwrap().clone().map(|text| ModelResult {
                text,
                tokens: self.usage.map(|u| u.0),
                cost_usd: self.usage.map(|u| u.1),
            })
        })
    }
}
struct TestHost {
    homes: AgentHomes,
    profile: ProfileStore,
    agent: Mutex<Snapshot>,
    busy: AtomicBool,
    model: ModelStub,
    events: Mutex<Vec<Value>>,
    notes: Mutex<Vec<String>>,
    entries: Vec<Value>,
    fresh_session: Option<AtomicUsize>,
}
impl Host for TestHost {
    fn homes(&self) -> &AgentHomes {
        &self.homes
    }
    fn model(&self) -> &dyn Model {
        &self.model
    }
    fn agent(&self, _: &str) -> Option<Snapshot> {
        Some(self.agent.lock().unwrap().clone())
    }
    fn busy(&self, _: &str) -> bool {
        self.busy.load(Ordering::SeqCst)
    }
    fn entries(&self, _: &str) -> Vec<Value> {
        let mut entries = self.entries.clone();
        if let Some(seq) = &self.fresh_session {
            let n = seq.fetch_add(1, Ordering::SeqCst);
            for (i, row) in entries.iter_mut().enumerate() {
                row["id"] = json!(format!("e{n}-{i}"));
            }
        }
        entries
    }
    fn broadcast(&self, v: Value) {
        self.events.lock().unwrap().push(v);
    }
    fn note(&self, _: &str, t: &str) {
        self.notes.lock().unwrap().push(t.into());
    }
    fn memory_changed(&self, _: &Agent, _: Vec<Entry>) {}
    fn soul_changed(&self, _: &Agent, soul: String) {
        self.agent.lock().unwrap().agent.instructions = soul;
    }
    fn profile(&self) -> Option<&ProfileStore> {
        Some(&self.profile)
    }
}
fn host(root: &Path, reply: Value) -> Arc<TestHost> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let runtime = Arc::new(Clock {
        now,
        seq: AtomicUsize::new(0),
    });
    Arc::new(TestHost {
        homes: AgentHomes::new(root.join("agents"), runtime.clone()),
        profile: ProfileStore::new(root.into(), runtime),
        agent: Mutex::new(Snapshot {
            agent: Agent {
                id: "a".into(),
                name: "Ada".into(),
                instructions: "Be precise.\nUse local tests.\nExplain changes.".into(),
            },
            dreaming: true,
            generation: 1,
        }),
        busy: AtomicBool::new(false),
        model: ModelStub {
            prompts: Mutex::new(Vec::new()),
            cwd: Mutex::new(None),
            usage: None,
            release: tokio::sync::Notify::new(),
            reply: Mutex::new(Ok(reply.to_string())),
            pending: AtomicBool::new(false),
            entered: tokio::sync::Notify::new(),
        },
        events: Mutex::new(vec![]),
        notes: Mutex::new(vec![]),
        fresh_session: None,
        entries: vec![
            json!({"id":"u1","kind":"user","text":"Always use tabs for indentation.","ts":now}),
        ],
    })
}
#[tokio::test]
async fn dream_lifecycle_undo_preserves_other_profile_changes() {
    let root = tempfile::tempdir().unwrap();
    let h = host(
        root.path(),
        json!({"memory":[{"op":"add","text":"Use tabs for indentation.","evidence":["d1"]}],"user":[{"text":"Prefer tabs for indentation.","evidence":["d1"]}],"diary":"Used tabs."}),
    );
    let d = Dreamer::new(h.clone());
    let a = h.agent.lock().unwrap().agent.clone();
    assert!(d
        .blocked(&h.agent.lock().unwrap(), false)
        .unwrap()
        .is_some());
    h.busy.store(true, Ordering::SeqCst);
    assert_eq!(d.dream_now("a").await.unwrap_err().status, 409);
    h.busy.store(false, Ordering::SeqCst);
    d.turn_ended(&a).unwrap();
    let record = d.dream_now("a").await.unwrap().unwrap();
    assert_eq!(record["status"], "applied");
    assert_eq!(h.homes.memory(&a).unwrap().len(), 1);
    assert_eq!(h.profile.entries().len(), 1);
    let other = h
        .profile
        .add(
            &json!("Prefer detailed diagrams."),
            &Value::Null,
            Meta::default(),
        )
        .unwrap()
        .entry;
    let id = text(&record, "id");
    let undone = d.undo(&a, id).unwrap();
    assert!(undone["undoneAt"].is_number());
    assert!(h.homes.memory(&a).unwrap().is_empty());
    assert_eq!(h.profile.entries(), vec![other]);
    assert_eq!(d.undo(&a, id).unwrap_err().status, 409);
    assert_eq!(d.list(&a).unwrap().len(), 1);
    assert_eq!(read_records(&h.homes, &a).unwrap().len(), 1);
    assert_eq!(read_reverts(&h.homes, &a).unwrap().len(), 1);
    assert!(!h.homes.path("a").unwrap().join(".dream.lock").exists());
}
#[tokio::test]
async fn abort_and_future_drop_release_lock_without_recording() {
    let root = tempfile::tempdir().unwrap();
    let h = host(root.path(), json!({}));
    h.model.pending.store(true, Ordering::SeqCst);
    let d = Arc::new(Dreamer::new(h.clone()));
    let task = tokio::spawn({
        let d = d.clone();
        async move { d.dream_now("a").await }
    });
    h.model.entered.notified().await;
    let second = Dreamer::new(h.clone());
    assert_eq!(second.dream_now("a").await.unwrap_err().status, 409);
    d.abort(Some("a"));
    assert!(task.await.unwrap().unwrap().is_none());
    let a = h.agent.lock().unwrap().agent.clone();
    assert!(read_records(&h.homes, &a).unwrap().is_empty());
    assert!(!h.homes.path("a").unwrap().join(".dream.lock").exists());
    let task = tokio::spawn({
        let d = d.clone();
        async move { d.dream_now("a").await }
    });
    h.model.entered.notified().await;
    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert!(!h.homes.path("a").unwrap().join(".dream.lock").exists());
    assert!(read_records(&h.homes, &a).unwrap().is_empty());
}
#[tokio::test]
async fn timeout_records_failure_but_keeps_cursor_and_turns() {
    let root = tempfile::tempdir().unwrap();
    let h = host(root.path(), json!({}));
    h.model.pending.store(true, Ordering::SeqCst);
    let mut d = Dreamer::new(h.clone());
    d.timeout = std::time::Duration::from_millis(1);
    let a = h.agent.lock().unwrap().agent.clone();
    h.homes.ensure(&a).unwrap();
    fs::write(
        h.homes.path("a").unwrap().join(".dream.json"),
        "{\"turnsSince\":4,\"lastEntryId\":\"old\"}\n",
    )
    .unwrap();
    let record = d.dream_now("a").await.unwrap().unwrap();
    assert_eq!(record["status"], "failed");
    assert_eq!(record["error"], "The dream took too long and was stopped.");
    let state = d.state(&a).unwrap();
    assert_eq!(state["turnsSince"], 4);
    assert_eq!(state["lastEntryId"], "old");
    assert!(state["lastDreamAt"].is_number());
}
#[tokio::test]
async fn stale_soul_and_changed_memory_refuse_destructive_restore() {
    let root = tempfile::tempdir().unwrap();
    let h = host(
        root.path(),
        json!({"memory":[{"op":"add","text":"Use tabs for indentation.","evidence":["d1"]}],"soul":{"proposal":"Be precise.\nUse local tests.\nExplain changes.\nUse tabs for indentation.","evidence":["d1"]}}),
    );
    let d = Dreamer::new(h.clone());
    let a = h.agent.lock().unwrap().agent.clone();
    let record = d.dream_now("a").await.unwrap().unwrap();
    assert!(d.proposal(&a).unwrap().is_some());
    h.homes.write_soul(&a, "User edited this.").unwrap();
    assert!(d.proposal(&a).unwrap().unwrap()["stale"] == true);
    assert_eq!(d.decide(&a, true).unwrap_err().status, 409);
    assert_eq!(h.homes.read_soul(&a).unwrap(), "User edited this.");
    h.homes
        .remember(
            &a,
            &json!("Keep unrelated documentation."),
            &Value::Null,
            None,
        )
        .unwrap();
    assert_eq!(d.undo(&a, text(&record, "id")).unwrap_err().status, 409);
    assert_eq!(h.homes.memory(&a).unwrap().len(), 2);
    d.decide(&a, false).unwrap();
    assert!(d.proposal(&a).unwrap().is_none());
    assert_eq!(
        d.state(&a).unwrap()["rejectedSoul"]["reason"],
        "the user rejected it"
    );
}
#[test]
fn too_many_removals_restore_exact_backup_and_keep_profile_independent() {
    let root = tempfile::tempdir().unwrap();
    let h = host(root.path(), json!({}));
    let a = h.agent.lock().unwrap().agent.clone();
    let entries = (0..8)
        .map(|i| {
            Entry::new(
                format!("{i:08x}"),
                format!("Use tabs for indentation {i}."),
                String::new(),
                0,
                None,
            )
        })
        .collect::<Vec<_>>();
    let backup = render_memory(&a.name, &entries) + "\nhand edited footer\n";
    h.homes.restore_memory(&a, &backup).unwrap();
    let reply = json!({"memory":(0..3).map(|i|json!({"op":"remove","ids":[format!("{i:08x}")],"evidence":["d1"]})).collect::<Vec<_>>()});
    let digest = build_digest(&h.entries, &json!({}), 12000);
    let applied = apply::apply_dream(&h.homes, &a, &reply, &digest, "test-rollback").unwrap();
    assert_eq!(applied.status, "rolled-back");
    assert_eq!(h.homes.memory_text(&a).unwrap(), backup);
    assert_eq!(applied.after, parse_memory(&backup));
}
#[test]
fn cross_device_failed_copy_keeps_source_and_existing_destination() {
    struct Failing;
    impl archive::MoveOps for Failing {
        fn rename(&self, _: &Path, _: &Path) -> io::Result<()> {
            Err(io::Error::from(io::ErrorKind::CrossesDevices))
        }
        fn copy(&self, _: &Path, to: &Path) -> io::Result<()> {
            fs::create_dir_all(to)?;
            fs::write(to.join("partial"), "partial")?;
            Err(io::Error::other("copy failed"))
        }
    }
    let root = tempfile::tempdir().unwrap();
    let from = root.path().join("from");
    fs::create_dir(&from).unwrap();
    fs::write(from.join("keep"), "valuable").unwrap();
    let to = root.path().join("to");
    assert!(archive::move_path(&from, &to, &Failing).is_err());
    assert!(!to.exists());
    assert_eq!(read(&from.join("keep")), "valuable");
    fs::create_dir(&to).unwrap();
    fs::write(to.join("existing"), "keep").unwrap();
    assert!(archive::move_path(&from, &to, &Failing).is_err());
    assert_eq!(read(&to.join("existing")), "keep");
    assert!(from.exists());
}
#[test]
fn walkthrough_validation_removes_partial_output_and_rejects_path_traversal() {
    struct HostStub;
    impl walkthroughs::Host for HostStub {
        fn root_of(&self, _: &Path) -> Option<walkthroughs::StepRoot> {
            None
        }
        fn diff(&self, _: &Path, _: &str) -> Result<String> {
            unreachable!()
        }
        fn head(&self, _: &Path) -> (Option<String>, Option<String>) {
            unreachable!()
        }
    }
    let root = tempfile::tempdir().unwrap();
    let ctx = walkthroughs::Context {
        agent_id: "a",
        agent_name: "Ada",
        dir: root.path(),
        cwd: root.path(),
        home: None,
        fallback: json!({"root":null}),
        host: &HostStub,
    };
    let input = json!({"title":"x","summary":"x","steps":[{"kind":"note","title":"Empty"},{"kind":"code","title":"Outside","path":"../private"}]});
    let e = walkthroughs::create(&ctx, &input, 0, "19700101-12345678").unwrap_err();
    assert!(e.message.contains("Step 1") && e.message.contains("Step 2"));
    assert!(!root.path().join("19700101-12345678").exists());
    assert!(walkthroughs::create(&ctx, &input, 0, "../escape").is_err());
    assert!(walkthroughs::read_walkthrough(root.path(), "../escape").is_err());
    assert!(walkthroughs::image(root.path(), "19700101-12345678", "../escape").is_err());
}

#[test]
fn archive_repairs_dirty_worktrees_and_refuses_locked_or_misdirected_registration() {
    struct GitStub {
        dirty: bool,
        repairs: AtomicUsize,
    }
    impl archive::Git for GitStub {
        fn run(&self, args: &[String], _: &Path) -> Result<String> {
            match args[0].as_str() {
                "status" => Ok(if self.dirty { " M source.rs" } else { "" }.into()),
                "rev-parse" => Ok("feature\n".into()),
                "worktree" => {
                    self.repairs.fetch_add(1, Ordering::SeqCst);
                    Ok(String::new())
                }
                _ => panic!("unexpected Git call {args:?}"),
            }
        }
    }
    for (dirty, locked, misdirected, action) in [
        (false, false, false, "unregistered"),
        (true, false, false, "repaired"),
        (false, true, false, "failed"),
        (false, false, true, "failed"),
    ] {
        let root = tempfile::tempdir().unwrap();
        let home = root.path().join("home");
        let work = home.join("work");
        let admin = root.path().join("repo/.git/worktrees/work");
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(&admin).unwrap();
        fs::write(work.join(".git"), format!("gitdir: {}\n", admin.display())).unwrap();
        fs::write(work.join("source.rs"), "valuable uncommitted source").unwrap();
        fs::write(admin.join("commondir"), "../..\n").unwrap();
        fs::write(
            admin.join("gitdir"),
            if misdirected {
                root.path().join("someone-else/.git")
            } else {
                work.join(".git")
            }
            .to_string_lossy()
            .as_bytes(),
        )
        .unwrap();
        if locked {
            fs::write(admin.join("locked"), "keep").unwrap();
        }
        let git = GitStub {
            dirty,
            repairs: AtomicUsize::new(0),
        };
        let archived = archive::archive(&archive::Input {
            home: &home,
            archive_root: &root.path().join("archives"),
            agent: json!({"id":"a","name":"Ada"}),
            transcript: None,
            extras: &[],
            now: 1762346533123,
            git: &git,
            moves: &archive::Filesystem,
        })
        .unwrap()
        .unwrap();
        assert_eq!(archived["worktrees"][0]["action"], action);
        assert_eq!(git.repairs.load(Ordering::SeqCst), usize::from(dirty));
        assert_eq!(admin.exists(), action != "unregistered");
        assert_eq!(
            read(&PathBuf::from(text(&archived, "dir")).join("work/source.rs")),
            "valuable uncommitted source"
        );
    }
}

#[cfg(unix)]
#[test]
fn archive_scan_and_produced_lines_do_not_follow_symlinks() {
    let root = tempfile::tempdir().unwrap();
    let home = root.path().join("home");
    let outside = root.path().join("outside");
    fs::create_dir(&home).unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(
        outside.join(".git"),
        "gitdir: /outside/.git/worktrees/hidden\n",
    )
    .unwrap();
    fs::write(outside.join("source"), "private\nprivate\n").unwrap();
    std::os::unix::fs::symlink(&outside, home.join("link")).unwrap();
    std::os::unix::fs::symlink(outside.join("source"), home.join("file")).unwrap();
    assert!(archive::find_worktrees(&home, 50_000).is_empty());
    assert_eq!(
        produced::untracked_lines(&home, &["link/source".into(), "file".into()]),
        1
    );
}

#[path = "ach560_dreams.rs"]
mod ach560_dreams;
