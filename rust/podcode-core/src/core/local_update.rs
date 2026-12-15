//! ACH-456: manager.localUpdate and its status row. Its restart entry is followed by ACH-430's
//! RestartDesk (restart_arming.rs), the one follower, as manager.ts's localUpdate arms through
//! restartSlotStart and watchRestart (ACH-474).
use super::{
    issues::IssuesService,
    router::{CoreRequest, CoreRouter, Handler},
    restart_arming::{is_source_repo, restart_line, restart_link, RestartDesk},
    runtime::{Runtime, Service},
};
use crate::proxy::{full, Body};
use hyper::{Method, Response, StatusCode};
use podcode_core::statics::AssetRoots;
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::Path,
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

static POST_VERSION: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
    regex::Regex::new(r"^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?$").unwrap()
});
static GET_VERSION: std::sync::LazyLock<regex::Regex> =
    std::sync::LazyLock::new(|| regex::Regex::new(r"^[0-9]+\.[0-9]+\.[0-9]+").unwrap());

pub struct LocalUpdateService {
    core: Arc<OnceLock<Weak<Runtime>>>,
    issues: Arc<IssuesService>,
    /// The restart slot's desk: its slot starts the run, and it follows the entry (ACH-474).
    restart: Arc<RestartDesk>,
    serial: Arc<tokio::sync::Mutex<()>>,
}
impl LocalUpdateService {
    pub fn new(issues: Arc<IssuesService>, restart: Arc<RestartDesk>) -> Self {
        Self { core: Default::default(), issues, restart, serial: Default::default() }
    }
    fn clone_service(&self) -> Self {
        Self { core: self.core.clone(), issues: self.issues.clone(), restart: self.restart.clone(), serial: self.serial.clone() }
    }
    fn entries(&self) -> Vec<Value> {
        self.issues
            .issues()
            .and_then(|i| i.store.view(None).ok())
            .and_then(|v| v["log"].as_array().cloned())
            .unwrap_or_default()
    }
    async fn status(&self, core: &Runtime, version: &str) -> Value {
        let entry = self
            .entries()
            .into_iter()
            .find(|e| e["restartSlot"].is_object());
        let Some(entry) = entry.filter(|e| {
            e["restartSlot"]["done"] != true
                || now_ms() - e["at"].as_f64().unwrap_or(0.0) <= 21_600_000.0
        }) else {
            return json!({"phase":"none","detail":""});
        };
        let store = core.store.lock().await;
        let busy: Vec<String> = store
            .agents()
            .filter(|a| matches!(a["status"].as_str(), Some("working" | "waiting")))
            .map(|a| s(a, "name").into())
            .collect();
        let turns = core.presentation.comms().map(|(c, _)| c.turns());
        let total = store
            .agents()
            .map(|a| {
                let id = s(a, "id");
                store
                    .messages()
                    .iter()
                    .filter(|m| m["status"] == "queued" && m["toAgentId"] == id)
                    .count()
                    + turns.as_ref().map_or(0, |t| t.queued_user_tasks(id))
            })
            .sum::<usize>();
        let super_id = store
            .agents()
            .find(|a| a["role"] == "super")
            .map(|a| s(a, "id"));
        let held = self.issues.issues().map_or(0, |i| i.held_count(super_id));
        let queued = total.saturating_sub(held);
        status_from_slot(
            &entry["restartSlot"],
            s(&entry, "summary"),
            version,
            &busy,
            queued,
        )
    }
    async fn update(&self, core: &Runtime, version: Option<&str>) -> Value {
        let _serial = self.serial.lock().await;
        let version = version.filter(|v| POST_VERSION.is_match(v));
        let fail = |detail: String| {
            log(
                core,
                "warn",
                &format!(
                    "local update{} not started: {detail}",
                    version.map(|v| format!(" to {v}")).unwrap_or_default()
                ),
            );
            json!({"phase":"failed","detail":detail})
        };
        let projects: Vec<_> = core
            .store
            .lock()
            .await
            .projects()
            .filter_map(|p| p["path"].as_str())
            .map(std::path::PathBuf::from)
            .filter(|p| is_source_repo(p))
            .collect();
        if projects.len() != 1 {
            return fail("PodCode's own source is not one of the projects here, so it cannot build the update.".into());
        }
        let repo = &projects[0];
        if let Some(version) = version {
            let tag = format!("refs/tags/v{version}^{{commit}}");
            let release = git(repo, &["rev-parse", "--verify", "--quiet", &tag]).await;
            let installed = AssetRoots::from_env()
                .and_then(|a| fs::read(a.dist.join("build.json")).ok())
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .and_then(|v| v["commit"].as_str().map(str::to_owned));
            if let Some(release) = release.filter(|r| !r.is_empty()) {
                if let Some(installed) = installed.filter(|s| !s.is_empty()) {
                    if git(repo, &["merge-base", "--is-ancestor", &release, &installed])
                        .await
                        .is_some()
                    {
                        log(core, "info", &format!("local update to {version}: this build ({installed}) already includes it"));
                        return json!({"phase":"current","detail":format!("This build already includes {version}.")});
                    }
                }
                if git(
                    repo,
                    &["merge-base", "--is-ancestor", &release, "refs/heads/main"],
                )
                .await
                .is_none()
                {
                    return fail(format!("Your local main does not include {version} yet. Pull main first, or download the release."));
                }
            }
        }
        // manager.ts localUpdate: the open entry as its slot stands now, then a new run if none is open.
        if self.restart.open_entry().is_some() {
            self.restart.sync(core).await;
        }
        if self.restart.open_entry().is_none() {
            // TypeScript's null restartSlotStart: before even looking for the app's paths.
            if !self.restart.slot().on() {
                return fail("The restart slot runs only in the PodCode app; it is not set up here.".into());
            }
            let repo_text = repo.to_string_lossy().into_owned();
            let started = self.restart.options(core, &repo_text).and_then(|options| self.restart.slot().start(&options));
            let state = match started {
                Ok(state) => state,
                Err(e) => return fail(format!("The restart slot did not start: {e}")),
            };
            if let Some(issues) = self.issues.issues() {
                let action = json!({"tool":"update","summary":restart_line(&state),"forUser":true,"restartSlot":restart_link(&state,&repo.to_string_lossy()),"why":format!("The user clicked \"Update to {}\" on a local build: the restart slot builds and installs the newest local main (ACH-239).",version.unwrap_or("the new version"))});
                if let Err(e) = issues.store.record(action.as_object().unwrap(), now_ms()) {
                    return fail(e.message);
                }
                let _ = issues.publish(core).await;
            }
            log(
                core,
                "info",
                &format!(
                    "local update{}: restart slot armed ({})",
                    version.map(|v| format!(" to {v}")).unwrap_or_default(),
                    s(&state, "id")
                ),
            );
            // manager.ts watchRestart: a pass now, then the desk follows it until its slot is done.
            self.restart.sync(core).await;
            self.restart.watch();
        } else {
            log(
                core,
                "info",
                &format!(
                    "local update{}: a restart is armed already; following it",
                    version.map(|v| format!(" to {v}")).unwrap_or_default()
                ),
            );
        }
        self.status(core, version.unwrap_or("the update")).await
    }
}
impl Service for LocalUpdateService {
    fn name(&self) -> &'static str {
        "local update"
    }
    fn routes(&self, router: &mut CoreRouter) -> Result<(), String> {
        for method in [Method::GET, Method::HEAD, Method::POST] {
            let service = Arc::new(self.clone_service());
            let handler: Handler = Arc::new(move |request: CoreRequest| {
                let service = service.clone();
                Box::pin(async move {
                    let Some(core) = service.core.get().and_then(Weak::upgrade) else {
                        return super::router::not_ported();
                    };
                    let method = request.req.method().clone();
                    let headers = request.req.headers().clone();
                    let result = if method == Method::POST {
                        let body =
                            match super::routes::read_json_limited(request.req, 2 * 1024 * 1024)
                                .await
                            {
                                Ok(body) => body.unwrap_or(Value::Null),
                                Err(e) if e.status() == StatusCode::PAYLOAD_TOO_LARGE => {
                                    return super::routes::json(
                                        StatusCode::PAYLOAD_TOO_LARGE,
                                        json!({"error":"That upload is too large."}),
                                    );
                                }
                                Err(e) => return e,
                            };
                        service.update(&core, body["version"].as_str()).await
                    } else {
                        let versions: Vec<_> = url::form_urlencoded::parse(
                            request.req.uri().query().unwrap_or("").as_bytes(),
                        )
                        .filter(|(k, _)| k == "version")
                        .map(|(_, v)| v.into_owned())
                        .collect();
                        let version = versions
                            .first()
                            .filter(|v| versions.len() == 1 && GET_VERSION.is_match(v));
                        service
                            .status(&core, version.map(String::as_str).unwrap_or("the update"))
                            .await
                    };
                    answer(result, &method, &headers)
                })
            });
            router.register(method, "/api/update/local", handler)?;
        }
        Ok(())
    }
    fn start(&self, core: Arc<Runtime>) {
        // The open restart entry is followed by the RestartDesk, from start-up too (ACH-474).
        let _ = self.core.set(Arc::downgrade(&core));
    }
}
fn answer(value: Value, method: &Method, headers: &hyper::HeaderMap) -> Response<Body> {
    use sha1::{Digest, Sha1};
    let text = value.to_string();
    let tag = format!(
        "W/\"{:x}-{}\"",
        text.len(),
        data_encoding::BASE64_NOPAD.encode(&Sha1::digest(text.as_bytes()))
    );
    let header = |key: &str| headers.get(key).and_then(|v| v.to_str().ok());
    let fresh = matches!(method, &Method::GET | &Method::HEAD)
        && !headers.contains_key("if-modified-since")
        && !header("cache-control").is_some_and(|v| v.split(',').any(|s| s.trim() == "no-cache"))
        && header("if-none-match").is_some_and(|v| {
            v == "*"
                || v.split(',')
                    .any(|s| s.trim().trim_start_matches("W/") == tag.trim_start_matches("W/"))
        });
    let mut response = full(
        if fresh {
            StatusCode::NOT_MODIFIED
        } else {
            StatusCode::OK
        },
        "application/json; charset=utf-8",
        if fresh || method == Method::HEAD {
            String::new()
        } else {
            text.clone()
        },
    );
    response.headers_mut().insert("etag", tag.parse().unwrap());
    if fresh {
        response.headers_mut().remove("content-type");
    } else {
        response
            .headers_mut()
            .insert("content-length", text.len().into());
    }
    response
}
fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}
fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
fn clip(s: &str, limit: usize) -> String {
    crate::state::js::clip(s, limit)
}
async fn git(repo: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = tokio::process::Command::new("git");
    cmd.args(args).current_dir(repo).kill_on_drop(true);
    for key in [
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_INDEX_FILE",
        "GIT_COMMON_DIR",
    ] {
        cmd.env_remove(key);
    }
    let out = tokio::time::timeout(Duration::from_secs(5), cmd.output())
        .await
        .ok()?
        .ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().into())
}
fn log(core: &Runtime, level: &str, text: &str) {
    let dir = core.data_dir.join("logs");
    let file = dir.join("updater.log");
    let _ = fs::create_dir_all(&dir);
    let line = format!(
        "{} {level}: {}\n",
        chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        text.split_whitespace().collect::<Vec<_>>().join(" ")
    );
    if fs::metadata(&file).is_ok_and(|m| m.len() + line.len() as u64 > 512 * 1024) {
        let _ = fs::rename(&file, dir.join("updater.1.log"));
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(file) {
        let _ = f.write_all(line.as_bytes());
    }
}

fn status_from_slot(
    slot: &Value,
    summary: &str,
    version: &str,
    busy: &[String],
    queued: usize,
) -> Value {
    let target = s(slot, "target");
    let short = if target.is_empty() {
        String::new()
    } else {
        format!(" (main {})", target.chars().take(7).collect::<String>())
    };
    let checks = slot["checks"].as_array().cloned().unwrap_or_default();
    let (phase, detail) = match s(slot, "phase") {
        "queued" | "building" => (
            "building",
            format!("Building {version} from your local main{short}."),
        ),
        "waiting" => {
            let idle = checks.iter().find(|c| c["name"] == "idle");
            if idle.is_none_or(|c| c["status"] != "passed") && !busy.is_empty() {
                let mut value = json!({"phase":"waiting","detail":format!("Built. Waiting for {} to finish {}, then it installs and restarts.",name_list(busy),if busy.len()==1{"its turn"}else{"their turns"}),"waitingOn":busy});
                if !target.is_empty() {
                    value["target"] = json!(target)
                }
                return value;
            }
            if idle.is_none_or(|c| c["status"] != "passed") && queued > 0 {
                ("waiting",format!("Built. Waiting for {queued} queued message{} to go out, then it installs and restarts.",if queued==1{""}else{"s"}))
            } else {
                (
                    "waiting",
                    checks
                        .iter()
                        .find(|c| c["status"] == "waiting" && c["name"] != "idle")
                        .map(|c| format!("Built. Waiting: {}", s(c, "detail")))
                        .unwrap_or_else(|| {
                            "Built. Waiting for a quiet moment to install and restart.".into()
                        }),
                )
            }
        }
        "restarting" | "verifying" => ("restarting", "Installing and restarting PodCode.".into()),
        "complete" => (
            "done",
            "Updated: PodCode restarted on the new build.".into(),
        ),
        _ => (
            "failed",
            if summary.is_empty() {
                "The update stopped."
            } else {
                summary
            }
            .into(),
        ),
    };
    let mut result = json!({"phase":phase,"detail":detail});
    if !target.is_empty() {
        result["target"] = json!(target)
    }
    result
}
fn name_list(names: &[String]) -> String {
    match names.len() {
        0 => String::new(),
        1 => names[0].clone(),
        2 | 3 => format!(
            "{} and {}",
            names[..names.len() - 1].join(", "),
            names.last().unwrap()
        ),
        _ => format!("{} and {} more", names[..3].join(", "), names.len() - 3),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn typescript_update_rows_and_journal_are_byte_identical() {
        let golden: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/local-update/golden.json"
        ))
        .unwrap();
        for case in golden["slots"].as_array().unwrap() {
            assert_eq!(
                restart_line(&case["state"]),
                case["summary"].as_str().unwrap()
            );
            assert_eq!(
                restart_link(&case["state"], "/fixture/repo").to_string(),
                case["link"].to_string()
            );
        }
        for case in golden["rows"].as_array().unwrap() {
            let busy = case["busy"]
                .as_array()
                .unwrap()
                .iter()
                .map(|s| s.as_str().unwrap().to_string())
                .collect::<Vec<_>>();
            assert_eq!(
                status_from_slot(
                    &golden["slots"][case["slotIndex"].as_u64().unwrap() as usize]["link"],
                    s(
                        &golden["slots"][case["slotIndex"].as_u64().unwrap() as usize],
                        "summary"
                    ),
                    "0.4.3",
                    &busy,
                    case["queued"].as_u64().unwrap() as usize
                )
                .to_string(),
                case["answer"].to_string()
            );
        }
    }
    use super::super::restart_arming::Slot;
    use super::super::wakeups::WakeupsService;
    use std::sync::Mutex;

    /// A stand-in restart slot: on, with fixture paths; a start writes the run's state, which reads give back.
    struct Stand {
        state: Mutex<Option<Value>>,
        starts: Mutex<Vec<Value>>,
        start_with: Value,
        node: bool,
    }
    impl Slot for Arc<Stand> {
        fn on(&self) -> bool { true }
        fn paths(&self) -> (String, Option<String>) { ("/fixture/app".into(), self.node.then(|| "/fixture/node".into())) }
        fn start(&self, options: &Value) -> Result<Value, String> {
            assert!(!self.start_with.is_null(), "an update worker must never start");
            self.starts.lock().unwrap().push(options.clone());
            *self.state.lock().unwrap() = Some(self.start_with.clone());
            Ok(self.start_with.clone())
        }
        fn read(&self, _options: &Value) -> Result<Option<Value>, String> { Ok(self.state.lock().unwrap().clone()) }
    }

    /// The core on `dir` with this home, the desk on the stand-in slot, and the update service on the desk.
    fn rig(dir: &Path, home: Value, start_with: Value, node: bool) -> (Arc<Runtime>, Arc<Stand>, Arc<RestartDesk>, LocalUpdateService) {
        fs::write(dir.join("state.json"), home.to_string()).unwrap();
        let issues = Arc::new(IssuesService::default());
        let comms = Arc::new(super::super::comms::CommsService::new(issues.clone()));
        let wakeups = Arc::new(WakeupsService::new(issues.clone(), comms.clone()));
        let core = Runtime::boot(dir, vec![issues.clone(), comms, wakeups.clone()]).unwrap();
        core.set_public_port(12345);
        let stand = Arc::new(Stand { state: Mutex::new(None), starts: Mutex::new(Vec::new()), start_with, node });
        let desk = RestartDesk::new(issues.clone(), wakeups, Arc::new(stand.clone()), false);
        desk.set_core(&core);
        let service = LocalUpdateService::new(issues, desk.clone());
        (core, stand, desk, service)
    }

    #[tokio::test]
    async fn local_update_retries_after_a_failed_build_and_needs_external_node() {
        for node in [true, false] {
            let dir = tempfile::tempdir().unwrap();
            let repo = dir.path().join("source");
            fs::create_dir_all(repo.join("scripts")).unwrap();
            fs::create_dir_all(repo.join("rust/podcode-core")).unwrap();
            fs::write(repo.join("scripts/restart-desktop.sh"), "fixture").unwrap();
            fs::write(repo.join("rust/podcode-core/Cargo.toml"), "[package]\nname = \"podcode-core\"\n").unwrap();
            let golden: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/local-update/golden.json")).unwrap();
            let home = json!({"projects":[{"id":"p","name":"PodCode","path":repo}],"settings":{"superPaused":true}});
            let (core, stand, desk, service) = rig(dir.path(), home, golden["slots"][0]["state"].clone(), node);
            let first = service.update(&core, Some("0.4.3")).await;
            if !node {
                assert_eq!(first["phase"], "failed");
                assert!(s(&first, "detail").starts_with("The restart slot did not start: The restart slot needs Node installed outside PodCode"));
                assert!(stand.starts.lock().unwrap().is_empty());
            } else {
                assert_eq!(first["phase"], "building");
                let mut failed = golden["slots"][6]["state"].clone();
                failed["checks"]["build"]["detail"] = json!("npm run dist exited 1");
                failed["error"] = json!("npm run dist exited 1");
                *stand.state.lock().unwrap() = Some(failed);
                desk.sync(&core).await;
                let status = service.status(&core, "0.4.3").await;
                assert_eq!(status["phase"], "failed");
                assert!(s(&status, "detail").contains("the build check failed: npm run dist exited 1. Nothing was replaced"));
                assert_eq!(service.update(&core, Some("0.4.3")).await["phase"], "building");
                assert_eq!(stand.starts.lock().unwrap().len(), 2);
            }
            core.shutdown();
        }
    }

    /// ACH-474: the update arms through the RestartDesk's slot and the desk is its one follower; a
    /// finished run reaches the SuperAgent once, by the watcher's keyed note.
    #[tokio::test]
    async fn the_update_arms_through_the_desk_which_follows_it_to_one_report() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("source");
        fs::create_dir_all(repo.join("scripts")).unwrap();
        fs::create_dir_all(repo.join("rust/podcode-core")).unwrap();
        fs::write(repo.join("scripts/restart-desktop.sh"), "fixture").unwrap();
        fs::write(repo.join("rust/podcode-core/Cargo.toml"), "[package]\nname = \"podcode-core\"\n").unwrap();
        let golden: Value = serde_json::from_str(include_str!("../../../../tests/fixtures/local-update/golden.json")).unwrap();
        let home = json!({
            "projects": [{ "id": "p", "name": "PodCode", "path": repo }],
            "agents": [{ "id": "s9", "name": "SuperAgent", "role": "super", "engine": "claude", "status": "idle", "autonomy": "readonly" }],
            "settings": { "superPaused": true },
        });
        let (core, stand, desk, service) = rig(dir.path(), home, golden["slots"][0]["state"].clone(), true);
        assert_eq!(service.update(&core, Some("0.4.3")).await["phase"], "building");
        assert_eq!(service.update(&core, Some("0.4.3")).await["phase"], "building", "armed already: followed, not started again");
        assert_eq!(stand.starts.lock().unwrap().len(), 1);
        assert_eq!(stand.starts.lock().unwrap()[0]["origin"], "http://127.0.0.1:12345");
        assert_eq!(service.entries().len(), 1);
        assert_eq!(service.entries()[0]["tool"], "update");
        assert_eq!(stand.starts.lock().unwrap()[0]["repo"], json!(repo));
        assert!(s(&service.entries()[0], "why").contains("clicked \"Update to 0.4.3\" on a local build"));
        let log = fs::read_to_string(dir.path().join("logs/updater.log")).unwrap();
        assert!(log.contains("info: local update to 0.4.3: restart slot armed (11111111-2222-3333-4444-555555555555)"));
        assert!(log.contains("a restart is armed already; following it"));

        *stand.state.lock().unwrap() = Some(golden["slots"][5]["state"].clone());
        desk.sync(&core).await;
        desk.sync(&core).await;
        assert_eq!(service.status(&core, "0.4.3").await["phase"], "done");
        assert!(desk.open_entry().is_none());
        let reports = |core: Arc<Runtime>| async move {
            core.store.lock().await.super_pending().iter().filter(|n| n.get("agentId").and_then(Value::as_str) == Some("restart_slot")).count()
        };
        assert_eq!(reports(core.clone()).await, 1, "one follower: the SuperAgent hears a finished run once");

        assert_eq!(service.update(&core, None).await["phase"], "building");
        assert_eq!(stand.starts.lock().unwrap().len(), 2);
        *stand.state.lock().unwrap() = None;
        desk.sync(&core).await;
        assert!(desk.open_entry().is_none());
        assert!(service.entries()[0]["summary"].as_str().unwrap().contains("gone or replaced"));
        core.shutdown();
    }

    #[tokio::test]
    async fn no_source_refuses_without_ever_invoking_the_worker() {
        let dir = tempfile::tempdir().unwrap();
        let (core, stand, _desk, service) = rig(dir.path(), json!({}), Value::Null, true);
        assert_eq!(
            service.update(&core, Some("0.4.3")).await,
            json!({"phase":"failed","detail":"PodCode's own source is not one of the projects here, so it cannot build the update."})
        );
        assert!(service.entries().is_empty());
        assert!(stand.starts.lock().unwrap().is_empty());
        core.shutdown();
    }
}
