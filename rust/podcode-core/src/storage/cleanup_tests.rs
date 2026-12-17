//! Replays testdata/storage_cleanup/cases.json: each scenario's fixture is built again here from the
//! same script (files, symlinks, git with the same identity and date, so the same commit ids), then
//! the Rust cleanup answers the same requests. Every answer must match TypeScript's, refusals
//! included, and so must what each step left behind: the tree, the backup refs, the worktree list and
//! the manifests. Ids, the backup folder's time and hex, a backup ref's random suffix and a linked
//! worktree's bytes are masked and named on both sides alike.

// The replay builds symlinks and reads inodes: Unix only. Its helpers are unused elsewhere.
#![cfg_attr(not(unix), allow(dead_code, unused_imports))]

use super::*;
use std::sync::Mutex as StdMutex;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../testdata/storage_cleanup/cases.json")).expect("storage_cleanup/cases.json")
}

fn pairs(value: &Value) -> Vec<(String, String)> {
    value.as_object().map(|m| m.iter().map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_string())).collect()).unwrap_or_default()
}

struct Fixture {
    base: PathBuf,
    env: Vec<(String, String)>,
    flags: Vec<String>,
}

impl Fixture {
    fn abs(&self, rel: &str) -> PathBuf {
        self.base.join(rel)
    }

    fn git(&self, cwd: &Path, args: &[String]) -> String {
        let mut command = Command::new("git");
        command.args(&self.flags).args(args).current_dir(cwd);
        for name in GIT_REPO_ENV {
            command.env_remove(name);
        }
        command.envs(self.env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
        let out = command.output().expect("git");
        assert!(out.status.success(), "git {args:?} in {}: {}", cwd.display(), String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn apply(&self, steps: &Value) {
        for step in steps.as_array().unwrap() {
            if let Some(file) = step["write"].as_str() {
                fs::create_dir_all(self.abs(file).parent().unwrap()).unwrap();
                fs::write(self.abs(file), step["text"].as_str().unwrap()).unwrap();
            } else if let Some(dir) = step["mkdir"].as_str() {
                fs::create_dir_all(self.abs(dir)).unwrap();
            } else if let Some(file) = step["remove"].as_str() {
                fs::remove_file(self.abs(file)).unwrap();
            } else if let Some(file) = step["removeAll"].as_str() {
                let path = self.abs(file);
                if path.is_dir() { let _ = fs::remove_dir_all(&path); } else { let _ = fs::remove_file(&path); }
            } else if let Some(file) = step["chmod"].as_str() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    fs::set_permissions(self.abs(file), fs::Permissions::from_mode(step["mode"].as_u64().unwrap() as u32)).unwrap();
                }
                #[cfg(not(unix))]
                let _ = file;
            } else if let Some(link) = step["symlink"].as_str() {
                fs::create_dir_all(self.abs(link).parent().unwrap()).unwrap();
                #[cfg(unix)]
                std::os::unix::fs::symlink(self.abs(step["to"].as_str().unwrap()), self.abs(link)).unwrap();
            } else if let Some(cwd) = step["git"].as_str() {
                let base = self.base.to_string_lossy();
                let args: Vec<String> = step["args"].as_array().unwrap().iter().map(|a| a.as_str().unwrap().replace("$BASE", &base)).collect();
                self.git(&self.abs(cwd), &args);
            }
        }
    }

    /// The oracle's mask: the root as $BASE, the backup folder's time and hex, a ref's random suffix.
    fn mask(&self, value: &Value) -> Value {
        let text = value.to_string().replace(&*self.base.to_string_lossy(), "$BASE");
        let text = regex::Regex::new(r"storage-cleanup-\d{13}-[a-f0-9]{16}").unwrap().replace_all(&text, "storage-cleanup-T-H");
        let text = regex::Regex::new(r"-storage-cleanup-[a-f0-9]{16}").unwrap().replace_all(&text, "-storage-cleanup-R");
        serde_json::from_str(&text).unwrap()
    }

    fn effects(&self, scenario: &Value) -> Value {
        let mut tree = Vec::new();
        fn walk(base: &Path, dir: &Path, out: &mut Vec<String>) {
            let mut names: Vec<_> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name()).collect();
            names.sort();
            for name in names {
                let file = dir.join(&name);
                let rel = relative(base, &file);
                let stat = fs::symlink_metadata(&file).unwrap();
                if stat.file_type().is_symlink() {
                    out.push(format!("l {rel}"));
                } else if stat.is_dir() {
                    out.push(format!("d {rel}"));
                    if name != ".git" {
                        walk(base, &file, out);
                    }
                } else if name == ".git" || name == "manifest.json" {
                    out.push(format!("f {rel}"));
                } else {
                    out.push(format!("f {rel} {}", stat.len()));
                }
            }
        }
        walk(&self.base, &self.base, &mut tree);
        let mut refs = Map::new();
        let mut worktrees = Map::new();
        for repo in scenario["repos"].as_array().cloned().unwrap_or_default() {
            let dir = self.abs(repo.as_str().unwrap());
            let listed = self.git(&dir, &["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"].map(String::from));
            refs.insert(repo.as_str().unwrap().into(), json!(listed.trim().split('\n').collect::<Vec<_>>()));
            let list = self.git(&dir, &["worktree", "list", "--porcelain"].map(String::from));
            worktrees.insert(repo.as_str().unwrap().into(), json!(list.trim().split('\n').filter(|l| l.starts_with("worktree ") || l.starts_with("branch ")).collect::<Vec<_>>()));
        }
        let mut manifests = Map::new();
        let backups = self.abs(".podcode/backups");
        if fs::symlink_metadata(&backups).is_ok_and(|m| m.is_dir()) {
            let mut names: Vec<_> = fs::read_dir(&backups).unwrap().map(|e| e.unwrap().file_name()).collect();
            names.sort();
            for name in names {
                let file = backups.join(&name).join("manifest.json");
                if file.exists() {
                    manifests.insert(name.to_string_lossy().into_owned(), json!(fs::read_to_string(file).unwrap()));
                }
            }
        }
        self.mask(&json!({ "tree": tree, "refs": refs, "worktrees": worktrees, "manifests": manifests }))
    }
}

/// The oracle's `named`: every `id` that names a listed candidate, as `kind:relPath`.
fn named(value: &Value, names: &HashMap<String, String>) -> Value {
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(k, v)| match (k.as_str(), v.as_str().and_then(|id| names.get(id))) {
                    ("id", Some(name)) => (k.clone(), json!(name)),
                    _ => (k.clone(), named(v, names)),
                })
                .collect(),
        ),
        Value::Array(items) => Value::Array(items.iter().map(|v| named(v, names)).collect()),
        other => other.clone(),
    }
}

fn worktree_bytes(items: &Value, kind_of: impl Fn(&Value) -> Option<String>) -> Value {
    Value::Array(items.as_array().unwrap().iter().map(|item| if kind_of(item).as_deref() == Some("worktree") { let mut i = item.clone(); i["bytes"] = json!("W"); i } else { item.clone() }).collect())
}

#[cfg(unix)]
#[test]
fn replays_typescripts_storage_cleanup() {
    let cases = cases();
    let isolation = pairs(&cases["gitIsolation"]);
    for scenario in cases["scenarios"].as_array().unwrap() {
        let name = scenario["name"].as_str().unwrap();
        let tmp = tempfile::tempdir().unwrap();
        let base = fs::canonicalize(tmp.path()).unwrap();
        let fixture = Fixture { base: base.clone(), env: pairs(&cases["fixtureEnv"]), flags: cases["fixtureFlags"].as_array().unwrap().iter().map(|f| f.as_str().unwrap().to_string()).collect() };
        fixture.apply(&scenario["steps"]);
        let data_dir = base.join(".podcode");
        fs::create_dir_all(&data_dir).unwrap();
        let agents: Arc<StdMutex<Vec<Owner>>> = Arc::new(StdMutex::new(
            scenario["agents"].as_array().unwrap().iter().map(|a| {
                let id = a["id"].as_str().unwrap().to_string();
                Owner {
                    name: a["name"].as_str().unwrap().into(),
                    status: a["status"].as_str().unwrap().into(),
                    home: data_dir.join("agents").join(&id),
                    worktree: a["worktree"].as_object().map(|w| {
                        let path = base.join(w["path"].as_str().unwrap());
                        let repo = base.join(w["repoRoot"].as_str().unwrap());
                        WorktreeRef { cwd: path.clone(), path, branch: w["branch"].as_str().unwrap().into(), git_dir: repo.join(".git"), repo_root: repo }
                    }),
                    id,
                }
            }).collect(),
        ));
        let projects: Arc<StdMutex<Vec<PathBuf>>> = Arc::new(StdMutex::new(scenario["projects"].as_array().unwrap().iter().map(|p| base.join(p.as_str().unwrap())).collect()));
        let executable = scenario["desktopExecutable"].as_str().unwrap_or(cases["executable"].as_str().unwrap()).replace("$BASE", &base.to_string_lossy());
        let deps = Deps {
            data_dir: data_dir.clone(),
            desktop_executable: Some(PathBuf::from(executable)),
            agents: { let a = agents.clone(); Arc::new(move || a.lock().unwrap().clone()) },
            projects: { let p = projects.clone(); Arc::new(move || p.lock().unwrap().clone()) },
            git_env: isolation.clone(),
        };
        let mut names: HashMap<String, String> = HashMap::new();
        for (i, result) in scenario["results"].as_array().unwrap().iter().enumerate() {
            let op = &result["op"];
            let at = format!("{name}: step {i} {op}");
            if op["candidates"] == json!(true) {
                let list = list_candidates(&deps).unwrap();
                for c in list.as_array().unwrap() {
                    names.insert(c["id"].as_str().unwrap().into(), format!("{}:{}", c["kind"].as_str().unwrap(), c["relPath"].as_str().unwrap()));
                }
                let answer = fixture.mask(&named(&worktree_bytes(&list, |c| c["kind"].as_str().map(String::from)), &names));
                assert_eq!(answer, result["answer"], "{at}");
            } else if op.get("cleanup").is_some() || op.get("cleanupRaw").is_some() {
                let by_name: HashMap<&String, &String> = names.iter().map(|(id, name)| (name, id)).collect();
                let ids = match op.get("cleanup") {
                    Some(list) => json!(list.as_array().unwrap().iter().map(|n| by_name.get(&n.as_str().unwrap().to_string()).map(|s| s.to_string()).unwrap_or_else(|| "f".repeat(64))).collect::<Vec<_>>()),
                    None => op["cleanupRaw"].clone(),
                };
                let kinds: HashMap<String, String> = names.iter().map(|(id, n)| (id.clone(), n.split(':').next().unwrap().to_string())).collect();
                match cleanup(&ids, &deps) {
                    Ok(mut r) => {
                        let any_worktree = r["removed"].as_array().unwrap().iter().any(|x| kinds.get(x["id"].as_str().unwrap()).map(String::as_str) == Some("worktree"));
                        r["removed"] = worktree_bytes(&r["removed"], |x| kinds.get(x["id"].as_str().unwrap()).cloned());
                        if any_worktree {
                            r["freedBytes"] = json!("W");
                        }
                        r["backupDir"] = r["backupDir"].as_str().map(|d| json!(relative(&data_dir, Path::new(d)))).unwrap_or(Value::Null);
                        assert_eq!(fixture.mask(&named(&r, &names)), result["answer"], "{at}");
                    }
                    Err((status, message)) => assert_eq!(json!({ "status": status, "message": message }), result["error"], "{at}"),
                }
            } else if op["empty"] == json!(true) {
                assert_eq!(empty_backups(&deps).unwrap(), result["answer"], "{at}");
            } else if op.get("steps").is_some() {
                fixture.apply(&op["steps"]);
            } else if let Some(statuses) = op["status"].as_object() {
                for (id, status) in statuses {
                    agents.lock().unwrap().iter_mut().find(|a| &a.id == id).unwrap().status = status.as_str().unwrap().into();
                }
            } else if let Some(project) = op["addProject"].as_str() {
                projects.lock().unwrap().push(base.join(project));
            } else if op["effects"] == json!(true) {
                let mut seen = fixture.effects(scenario);
                let manifests = seen["manifests"].as_object().cloned().unwrap_or_default();
                for (key, text) in manifests {
                    if let Ok(parsed) = serde_json::from_str::<Value>(text.as_str().unwrap()) {
                        let mut manifest = named(&parsed, &names);
                        if manifest["items"].is_array() {
                            manifest["items"] = worktree_bytes(&manifest["items"], |i| i.get("kind").and_then(Value::as_str).map(String::from));
                        }
                        seen["manifests"][key] = manifest;
                    }
                }
                assert_eq!(named(&seen, &names), result["effects"], "{at}: what it left behind");
            }
        }
    }
}

#[test]
fn identities_are_typescripts() {
    let recorded: Value = serde_json::from_str(include_str!("../../testdata/storage_cleanup/identities.json")).unwrap();
    assert!(!recorded.as_array().unwrap().is_empty());
    for r in recorded.as_array().unwrap() {
        let id = identity_of(r["kind"].as_str().unwrap(), r["agentId"].as_str().unwrap(), r["relPath"].as_str().unwrap(), r["dev"].as_f64().unwrap(), r["ino"].as_f64().unwrap());
        assert_eq!(id, r["id"].as_str().unwrap(), "{r}");
    }
}

#[test]
fn paths_resolve_and_relate_as_nodes_path_module() {
    assert_eq!(resolve(Path::new("/a/b/../c/./d")), PathBuf::from("/a/c/d"));
    assert_eq!(resolve(Path::new("/../a/..")), PathBuf::from("/"), "never above the root");
    assert_eq!(resolve(Path::new("a/../../b")), PathBuf::from("/b"), "no root: from /, as before");
    assert_eq!(relative(Path::new("/a/b"), Path::new("/a/b/c/d")), "c/d");
    assert_eq!(relative(Path::new("/a/b"), Path::new("/a/x")), "../x");
    assert_eq!(relative(Path::new("/a/b"), Path::new("/a/b")), "");
    assert!(within(Path::new("/a"), Path::new("/a/b")) && !within(Path::new("/a"), Path::new("/a")) && !within(Path::new("/a/b"), Path::new("/a/bc")));
    assert!(is_output("build-web") && !is_output("build-") && is_output(".vite") && !is_output("src"));
    assert!(is_backup_name("storage-cleanup-1796000000000-0123456789abcdef") && !is_backup_name("storage-cleanup-17960000000-0123456789abcdef"));
}

/// ACH-414: on Windows the drive stays, verbatim (canonicalized) paths included, so a data dir on C:
/// is never read as a folder on the current drive.
#[cfg(windows)]
#[test]
fn windows_paths_keep_their_drive() {
    assert_eq!(resolve(Path::new(r"C:\Users\me\.podcode\..\data")), PathBuf::from(r"C:\Users\me\data"));
    assert_eq!(resolve(Path::new(r"\\?\C:\Users\me\.podcode")), PathBuf::from(r"\\?\C:\Users\me\.podcode"));
    assert_eq!(resolve(Path::new(r"C:\..")), PathBuf::from(r"C:\"));
    assert_eq!(relative(Path::new(r"C:\data"), Path::new(r"C:\data\backups\x")), "backups/x");
    assert!(within(Path::new(r"C:\data"), Path::new(r"C:\data\b")) && !within(Path::new(r"C:\data"), Path::new(r"D:\data\b")));
    // The data dir the route tests use: a real temp folder, found as it is.
    let dir = tempfile::tempdir().unwrap();
    assert!(std::fs::metadata(resolve(dir.path())).unwrap().is_dir());
}

// Swap only the selected directory between its final identity check and the real rename.
// Thread-local because cleanup runs synchronously and other fixtures run in parallel.
#[cfg(unix)]
pub(super) mod race_fs {
    use std::{fs, path::{Path, PathBuf}};
    pub use fs::symlink_metadata;
    thread_local! {
        pub static REPLACE: std::cell::Cell<Option<(PathBuf, bool)>> = const { std::cell::Cell::new(None) };
    }
    pub fn rename(from: &Path, to: &Path) -> std::io::Result<()> {
        let Some((selected, occupy)) = REPLACE.take() else { return fs::rename(from, to) };
        assert_eq!(from, selected);
        fs::rename(from, from.with_file_name("original"))?;
        fs::create_dir(from)?;
        fs::write(from.join("replacement.txt"), "replacement")?;
        fs::rename(from, to)?;
        if occupy {
            fs::create_dir(from)?;
            fs::write(from.join("occupied.txt"), "do not overwrite")?;
        }
        Ok(())
    }
}

#[cfg(unix)]
#[test]
fn a_replacement_is_rolled_back_or_quarantined_if_the_original_name_is_occupied() {
    for occupy in [false, true] {
        let tmp = tempfile::tempdir().unwrap();
        let data_dir = fs::canonicalize(tmp.path()).unwrap();
        let home = data_dir.join("agents/idle");
        let workspace = home.join("workspace");
        let output = workspace.join("node_modules");
        fs::create_dir_all(&output).unwrap();
        fs::write(workspace.join("package.json"), "{}").unwrap();
        fs::write(output.join("file.txt"), "payload").unwrap();
        let agent = Owner { id: "idle".into(), name: "idle".into(), home, status: "done".into(), worktree: None };
        let deps = Deps { data_dir, desktop_executable: None, agents: Arc::new(move || vec![agent.clone()]), projects: Arc::new(Vec::new), git_env: vec![] };
        let selected = list_candidates(&deps).unwrap();
        race_fs::REPLACE.set(Some((output.clone(), occupy)));
        let result = cleanup(&json!([selected[0]["id"]]), &deps).unwrap();
        assert_eq!(result["removed"], json!([]));
        assert_eq!(result["skipped"].as_array().unwrap().len(), 1);
        let reason = result["skipped"][0]["reason"].as_str().unwrap();
        let backup = Path::new(result["backupDir"].as_str().unwrap());
        let manifest: Value = serde_json::from_slice(&fs::read(backup.join("manifest.json")).unwrap()).unwrap();
        let outcome = &manifest["items"][0]["outcome"];
        assert_eq!(fs::read_to_string(workspace.join("original/file.txt")).unwrap(), "payload");
        if occupy {
            assert!(reason.contains("manual inspection"));
            assert_eq!(outcome, "quarantined");
            assert_eq!(empty_backups(&deps).unwrap()["freedBytes"], 0);
            assert!(backup.exists());
            assert_eq!(fs::read_to_string(backup.join("agents/idle/workspace/node_modules/replacement.txt")).unwrap(), "replacement");
            assert_eq!(fs::read_to_string(output.join("occupied.txt")).unwrap(), "do not overwrite");
        } else {
            assert!(reason.contains("rolled back"));
            assert_eq!(outcome, "skipped");
            assert_eq!(fs::read_to_string(output.join("replacement.txt")).unwrap(), "replacement");
        }
    }
}

#[cfg(unix)]
#[test]
fn real_output_beside_symlink_in_aliased_data_root() {
    use std::os::unix::fs::symlink;

    let temp = tempfile::tempdir().unwrap();
    let data = temp.path().join("data-real");
    let alias = temp.path().join("data-alias");
    let workspace = data.join("agents/idle/workspace");
    let output = workspace.join("node_modules");
    fs::create_dir_all(&output).unwrap();
    fs::write(workspace.join("package.json"), b"{}").unwrap();
    fs::write(output.join("file.txt"), b"bytes").unwrap();
    symlink(&data, &alias).unwrap();
    let owner = Owner { id: "idle".into(), name: "idle".into(), home: alias.join("agents/idle"), status: "done".into(), worktree: None };
    let deps = Deps {
        data_dir: alias,
        desktop_executable: None,
        agents: Arc::new(move || vec![owner.clone()]),
        projects: Arc::new(Vec::new),
        git_env: vec![],
    };

    let expected = list_candidates(&deps).unwrap();
    assert_eq!(expected.as_array().unwrap().len(), 1);
    assert_eq!(expected[0]["relPath"], "agents/idle/workspace/node_modules");
    let link = workspace.join("dist");
    symlink(&output, &link).unwrap();
    assert_eq!(list_candidates(&deps).unwrap(), expected);

    // The original selection stays valid. Only the real directory moves to backup.
    let result = cleanup(&json!([expected[0]["id"]]), &deps).unwrap();
    assert_eq!(result["removed"].as_array().unwrap().len(), 1, "{result}");
    let backup = Path::new(result["backupDir"].as_str().unwrap());
    assert!(backup.starts_with(fs::canonicalize(&data).unwrap().join("backups")));
    assert_eq!(fs::read(backup.join("agents/idle/workspace/node_modules/file.txt")).unwrap(), b"bytes");
    assert!(!output.exists());
    assert!(empty_backups(&deps).unwrap()["freedBytes"].as_u64().unwrap() > 0);
    assert_eq!(fs::read_link(&link).unwrap(), output);
}

/// ACH-566: boot gives every agent the home its id names, so a home forged in state.json no longer
/// reaches cleanup; the guard still holds should one arrive another way. Only
/// `<data dir>/agents/<id>/workspace` is an agent's private root.
#[test]
fn a_forged_home_is_no_private_root() {
    let data = std::env::temp_dir().join("podcode-cleanup-data");
    let owner = |id: &str, home: PathBuf| Owner { id: id.into(), name: id.into(), home, status: "done".into(), worktree: None };
    assert_eq!(private_root(&data, &owner("a1", data.join("agents").join("a1"))), Some(data.join("agents").join("a1").join("workspace")));
    assert_eq!(private_root(&data, &owner("a1", std::env::temp_dir().join("outside"))), None, "a home outside the data folder");
    assert_eq!(private_root(&data, &owner("a1", data.join("agents").join("b2"))), None, "another agent's home");
    assert_eq!(private_root(&data, &owner("a1", data.join("agents").join("b2").join("..").join("a1"))), Some(data.join("agents").join("a1").join("workspace")), "resolved first");
}
