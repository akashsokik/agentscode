//! ACH-456: manager.localUpdate, its status row and the restart journal follower.
use super::{
    issues::IssuesService,
    router::{CoreRequest, CoreRouter, Handler},
    runtime::{Runtime, Service},
    wakeups::WakeupsService,
};
use crate::{
    proxy::{full, Body},
    restart_slot,
};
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

type Paths = Arc<dyn Fn() -> Result<(String, String), String> + Send + Sync>;
type Start = Arc<dyn Fn(&Value) -> Result<Value, String> + Send + Sync>;
pub struct LocalUpdateService {
    core: Arc<OnceLock<Weak<Runtime>>>,
    issues: Arc<IssuesService>,
    wakeups: Arc<WakeupsService>,
    serial: Arc<tokio::sync::Mutex<()>>,
    start: Start,
    paths: Paths,
}
impl LocalUpdateService {
    pub fn new(issues: Arc<IssuesService>, wakeups: Arc<WakeupsService>) -> Self {
        Self {
            core: Default::default(),
            issues,
            wakeups,
            serial: Default::default(),
            paths: Arc::new(|| {
                let runtime = ["/opt/homebrew/bin/node", "/usr/local/bin/node"].into_iter().find(|p| Path::new(p).exists())
                    .ok_or("The restart slot needs Node installed outside PodCode (Homebrew or /usr/local); none was found.")?;
                Ok(("/Applications/PodCode.app".into(), runtime.into()))
            }),
            start: Arc::new(|options| {
                // A contract host must never stage a native updater, even if a fixture looks like our source.
                if cfg!(test) || super::wakeups::contract_run() {
                    return Err(
                        "The restart slot runs only in the PodCode app; it is not set up here."
                            .into(),
                    );
                }
                let binary = std::env::current_exe().map_err(|e| e.to_string())?;
                restart_slot::worker::start(
                    options,
                    &binary,
                    &std::env::vars().collect::<Vec<_>>(),
                    cfg!(target_os = "macos"),
                )
                .map(|s| s.state)
            }),
        }
    }
    fn clone_service(&self) -> Self {
        Self {
            core: self.core.clone(),
            issues: self.issues.clone(),
            wakeups: self.wakeups.clone(),
            serial: self.serial.clone(),
            start: self.start.clone(),
            paths: self.paths.clone(),
        }
    }
    fn entries(&self) -> Vec<Value> {
        self.issues
            .issues()
            .and_then(|i| i.store.view(None).ok())
            .and_then(|v| v["log"].as_array().cloned())
            .unwrap_or_default()
    }
    fn open(&self) -> Option<Value> {
        self.entries()
            .into_iter()
            .find(|e| e["restartSlot"].is_object() && e["restartSlot"]["done"] != true)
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
            .filter(|p| {
                p.join("scripts/restart-desktop.sh").exists()
                    && p.join("server/restartSlot.ts").exists()
            })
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
        self.sync(core).await;
        if self.open().is_none() {
            // Like the TS harness's null restartSlotStart; before even looking for installed app paths.
            if super::wakeups::contract_run() {
                return fail(
                    "The restart slot runs only in the PodCode app; it is not set up here.".into(),
                );
            }
            let (app_path, runtime) = match (self.paths)() {
                Ok(paths) => paths,
                Err(e) => return fail(format!("The restart slot did not start: {e}")),
            };
            let Some(port) = core.public_port() else {
                return fail(
                    "The restart slot runs only in the PodCode app; it is not set up here.".into(),
                );
            };
            let options = json!({"repo":repo,"dataDir":core.data_dir,"appPath":app_path,"runtime":runtime,"origin":format!("http://127.0.0.1:{port}")});
            let state = match (self.start)(&options) {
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
            self.sync(core).await;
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
    async fn sync(&self, core: &Runtime) {
        // A finished entry may uncover an older open entry, as manager.syncRestart recurses.
        while let Some(entry) = self.open() {
            let slot = &entry["restartSlot"];
            let state = crate::restart_state::read(&core.data_dir);
            let next = match &state {
                Ok(Some(state)) if state["id"] == slot["id"] => {
                    json!({"summary":restart_line(state),"restartSlot":restart_link(state,s(slot,"repo"))})
                }
                _ => {
                    let why = state
                        .err()
                        .map(|e| format!("unreadable ({})", clip(&e, 160)))
                        .unwrap_or_else(|| "gone or replaced by another run".into());
                    let mut slot = slot.clone();
                    slot["done"] = json!(true);
                    json!({"summary":format!("Restart: its slot record is {why}, so it is no longer followed. Check PodCode by hand."),"restartSlot":slot})
                }
            };
            if next["summary"] == entry["summary"] && next["restartSlot"] == entry["restartSlot"] {
                return;
            }
            let Some(issues) = self.issues.issues() else {
                return;
            };
            if issues
                .store
                .update_action(s(&entry, "id"), next.as_object().unwrap())
                .is_err()
            {
                return;
            }
            let _ = issues.publish(core).await;
            if next["restartSlot"]["done"] != true {
                return;
            }
            self.wakeups
                .note(
                    core,
                    "restart_slot",
                    &format!("restart:{}", s(slot, "id")),
                    &restart_report(s(&next, "summary"), &next["restartSlot"]),
                )
                .await;
        }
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
        let _ = self.core.set(Arc::downgrade(&core));
        let service = self.clone_service();
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        runtime.spawn(async move {
            loop {
                let Some(core) = service
                    .core
                    .get()
                    .and_then(Weak::upgrade)
                    .filter(|c| !c.shutting_down())
                else {
                    break;
                };
                {
                    let _serial = service.serial.lock().await;
                    service.sync(&core).await;
                }
                drop(core);
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        });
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
fn clean(text: &str, limit: usize) -> String {
    clip(
        &text.split_whitespace().collect::<Vec<_>>().join(" "),
        limit,
    )
}
fn restart_link(state: &Value, repo: &str) -> Value {
    let checks:Vec<_>=restart_slot::CHECKS.iter().map(|name|{let check=&state["checks"][name];json!({"name":name,"status":check["status"].as_str().unwrap_or("pending"),"detail":clean(s(check,"detail"),300)})}).collect();
    let mut link = json!({"id":state["id"],"repo":repo,"phase":state["phase"]});
    if !s(state, "target").is_empty() {
        link["target"] = state["target"].clone()
    }
    link["checks"] = json!(checks);
    let backup = &state["checks"]["backup"];
    if backup["status"] == "passed" && !s(backup, "detail").is_empty() {
        link["backup"] = backup["detail"].clone()
    }
    link["done"] = json!(matches!(s(state, "phase"), "complete" | "needs_attention"));
    link
}
fn check_name(name: &str) -> &str {
    match name {
        "bundle" => "bundle guard",
        "idle" => "no agent mid-turn",
        "window_before" => "signed-in window",
        "unlocked" => "screen unlocked",
        "mail_before" => "mail before the quit",
        "mail_after" => "mail after the start",
        "served_commit" => "served commit",
        "window_after" => "window after the start",
        _ => name,
    }
}
fn restart_line(state: &Value) -> String {
    let target = s(state, "target");
    let to = if target.is_empty() {
        "the newest main".into()
    } else {
        target.chars().take(7).collect::<String>()
    };
    let checks = &state["checks"];
    match s(state,"phase"){
        "queued"=>"Restart to the newest main: armed. The slot builds it, waits for no agent mid-turn and a signed-in window, then restarts PodCode and checks it.".into(),
        "building"=>format!("Restart to {to}: building it."),
        "waiting"=>format!("Restart to {to}: built, waiting{}.",restart_slot::CHECKS.iter().find(|n|checks[n]["status"]=="waiting").map(|n|format!(" for {} ({})",check_name(n),clean(s(&checks[n],"detail"),160))).unwrap_or_default()),
        "restarting"=>format!("Restart to {to}: restarting PodCode."),
        "verifying"=>format!("Restart to {to}: restarted, checking it ({} of 15 checks passed).",restart_slot::CHECKS.iter().filter(|n|checks[n]["status"]=="passed").count()),
        "complete"=>format!("Restart to {to}: verified, all 15 checks passed."),
        _=>{
            let what=restart_slot::CHECKS.iter().find(|n|checks[n]["status"]=="failed").map(|n|format!("the {} check failed: {}",check_name(n),clean(s(&checks[n],"detail"),160))).unwrap_or_else(||{let e=clean(s(state,"error"),160);if e.is_empty(){"it stopped".into()}else{e}});
            let backup=if checks["backup"]["status"]=="passed"{s(&checks["backup"],"detail")}else{""};
            let fallback=if checks["restart"]["status"]=="passed"{if backup.is_empty(){"PodCode was replaced, and no backup was recorded.".into()}else{format!("The last good build is the backup at {backup}.")}}else{format!("Nothing was replaced: the installed app is still the last good build{}.",if backup.is_empty(){String::new()}else{format!(" (backed up at {backup} too)")})};
            format!("Restart to {to} failed: {what}. {fallback}")
        }
    }
}
fn restart_report(summary: &str, slot: &Value) -> String {
    let notable = slot["checks"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .filter(|c| c["status"] != "passed")
        .map(|c| {
            format!(
                "{}: {}{}",
                check_name(s(c, "name")),
                s(c, "status"),
                if s(c, "detail").is_empty() {
                    String::new()
                } else {
                    format!(" ({})", s(c, "detail"))
                }
            )
        })
        .collect::<Vec<_>>();
    format!(
        "{summary}{}",
        if notable.is_empty() {
            String::new()
        } else {
            format!(" Checks not passed: {}.", notable.join("; "))
        }
    )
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
    #[tokio::test]
    async fn one_mock_worker_is_followed_to_completion_and_a_missing_record_is_final() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("source");
        fs::create_dir_all(repo.join("scripts")).unwrap();
        fs::create_dir_all(repo.join("server")).unwrap();
        fs::write(repo.join("scripts/restart-desktop.sh"), "fixture").unwrap();
        fs::write(repo.join("server/restartSlot.ts"), "fixture").unwrap();
        fs::write(
            dir.path().join("state.json"),
            json!({"projects":[{"id":"p","name":"PodCode","path":repo}]}).to_string(),
        )
        .unwrap();
        let issues = Arc::new(IssuesService::default());
        let comms = Arc::new(super::super::comms::CommsService::new(issues.clone()));
        let wakeups = Arc::new(WakeupsService::new(issues.clone(), comms.clone()));
        let core = Runtime::boot(dir.path(), vec![issues.clone(), comms]).unwrap();
        core.set_public_port(12345);
        let golden: Value = serde_json::from_str(include_str!(
            "../../../../tests/fixtures/local-update/golden.json"
        ))
        .unwrap();
        let state = golden["slots"][0]["state"].clone();
        let count = Arc::new(AtomicUsize::new(0));
        let counted = count.clone();
        let home = dir.path().to_path_buf();
        let mut service = LocalUpdateService::new(issues, wakeups);
        service.paths = Arc::new(|| Ok(("/fixture/app".into(), "/fixture/node".into())));
        service.start = Arc::new(move |options| {
            assert_eq!(options["origin"], "http://127.0.0.1:12345");
            counted.fetch_add(1, Ordering::SeqCst);
            crate::restart_state::write(&home, &state).unwrap();
            Ok(state.clone())
        });
        assert_eq!(service.update(&core, None).await["phase"], "building");
        assert_eq!(service.update(&core, None).await["phase"], "building");
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert_eq!(service.entries().len(), 1);
        crate::restart_state::write(dir.path(), &golden["slots"][5]["state"]).unwrap();
        service.sync(&core).await;
        assert_eq!(service.status(&core, "0.4.3").await["phase"], "done");
        assert!(service.open().is_none());
        assert_eq!(service.update(&core, None).await["phase"], "building");
        assert_eq!(count.load(Ordering::SeqCst), 2);
        fs::remove_file(crate::restart_state::state_path(dir.path())).unwrap();
        service.sync(&core).await;
        assert!(service.open().is_none());
        assert!(service.entries()[0]["summary"]
            .as_str()
            .unwrap()
            .contains("gone or replaced"));
        core.shutdown();
    }
    #[tokio::test]
    async fn no_source_refuses_without_ever_invoking_the_worker() {
        let dir = tempfile::tempdir().unwrap();
        let issues = Arc::new(IssuesService::default());
        let comms = Arc::new(super::super::comms::CommsService::new(issues.clone()));
        let wakeups = Arc::new(WakeupsService::new(issues.clone(), comms.clone()));
        let core = Runtime::boot(dir.path(), vec![issues.clone(), comms]).unwrap();
        let mut service = LocalUpdateService::new(issues, wakeups);
        service.start = Arc::new(|_| panic!("an update worker must never start"));
        assert_eq!(
            service.update(&core, Some("0.4.3")).await,
            json!({"phase":"failed","detail":"PodCode's own source is not one of the projects here, so it cannot build the update."})
        );
        assert!(service.entries().is_empty());
        assert!(!dir.path().join("restart-slot").exists());
        core.shutdown();
    }
}
