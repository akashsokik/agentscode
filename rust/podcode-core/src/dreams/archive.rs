//! Archive an agent without discarding its work. Git and filesystem moves are injectable.
use super::attachments::copy_exclusive;
use super::walkthroughs::normalize;
use super::*;
use serde_json::json;
use unicode_normalization::UnicodeNormalization;
pub const ARCHIVE_META: &str = ".archived.json";
pub const ARCHIVE_TRANSCRIPT: &str = "transcript.jsonl";
pub const ARCHIVE_EXTRAS: &str = ".archive-extras";
/// Implementations must use the application's Git service (scrubbed env, no hooks/fsmonitor).
pub trait Git {
    fn run(&self, args: &[String], cwd: &Path) -> Result<String>;
}
pub fn slug(name: &str) -> String {
    let name = name.to_lowercase().nfkd().collect::<String>();
    let re = regex::Regex::new("[^a-z0-9]+").unwrap();
    let s = re.replace_all(&name, "-");
    let s = s.trim_matches('-').chars().take(40).collect::<String>();
    if s.is_empty() {
        "agent".into()
    } else {
        s
    }
}
pub fn stamp(ms: i64) -> String {
    iso(ms)
        .replace(['-', ':'], "")
        .replace('T', "-")
        .trim_end_matches('Z')
        .into()
}
pub fn archive_dir(root: &Path, id: &str, name: &str, now: i64) -> Result<PathBuf> {
    let base = child(root, &format!("{id}-{}-{}", slug(name), stamp(now)))?;
    let mut dir = base.clone();
    let mut n = 2;
    while dir.exists() {
        dir = PathBuf::from(format!("{}-{n}", base.display()));
        n += 1;
    }
    Ok(dir)
}
#[derive(Clone, Debug)]
pub struct FoundWorktree {
    pub dir: PathBuf,
    pub gitdir: PathBuf,
}
pub fn find_worktrees(root: &Path, max_visits: usize) -> Vec<FoundWorktree> {
    fn walk(dir: &Path, max: usize, visits: &mut usize, out: &mut Vec<FoundWorktree>) {
        *visits += 1;
        if *visits > max {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        let mut entries = entries.flatten().collect::<Vec<_>>();
        entries.sort_by_key(|e| e.file_name());
        if entries
            .iter()
            .any(|e| e.file_name() == ".git" && e.file_type().is_ok_and(|t| t.is_file()))
        {
            let text = read(&dir.join(".git"));
            let re = regex::Regex::new(r"(?m)^gitdir:\s*(.+)$").unwrap();
            if let Some(c) = re.captures(&text) {
                let resolved = normalize(&dir.join(trim(&c[1])));
                if resolved
                    .parent()
                    .and_then(Path::file_name)
                    .is_some_and(|s| s == "worktrees")
                {
                    out.push(FoundWorktree {
                        dir: dir.into(),
                        gitdir: resolved,
                    });
                }
            }
            return;
        }
        for e in entries {
            if e.file_type().is_ok_and(|t| t.is_dir())
                && e.file_name() != ".git"
                && e.file_name() != "node_modules"
            {
                walk(&e.path(), max, visits, out);
            }
        }
    }
    let mut out = vec![];
    let mut visits = 0;
    walk(root, max_visits, &mut visits, &mut out);
    if visits > max_visits {
        eprintln!(
            "[archive] stopped looking for worktrees under {} after {max_visits} folders; any deeper ones move as plain files",
            root.display()
        );
    }
    out
}
fn common_dir(gitdir: &Path) -> PathBuf {
    match fs::read_to_string(gitdir.join("commondir")) {
        Ok(s) => normalize(&gitdir.join(trim(&s))),
        Err(_) => normalize(&gitdir.join("../..")),
    }
}
pub trait MoveOps {
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()>;
    fn copy(&self, from: &Path, to: &Path) -> io::Result<()>;
}
pub struct Filesystem;
impl MoveOps for Filesystem {
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        fs::rename(from, to)
    }
    fn copy(&self, from: &Path, to: &Path) -> io::Result<()> {
        copy_tree(from, to)
    }
}
fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(from)?;
    if meta.file_type().is_symlink() {
        let target = fs::read_link(from)?;
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, to)?;
        }
        #[cfg(windows)]
        {
            if fs::metadata(from)?.is_dir() {
                std::os::windows::fs::symlink_dir(target, to)?;
            } else {
                std::os::windows::fs::symlink_file(target, to)?;
            }
        }
    } else if meta.is_dir() {
        fs::create_dir(to)?;
        for e in fs::read_dir(from)? {
            let e = e?;
            copy_tree(&e.path(), &to.join(e.file_name()))?;
        }
        fs::set_permissions(to, meta.permissions())?;
    } else {
        copy_exclusive(from, to)?;
        fs::set_permissions(to, meta.permissions())?;
    }
    Ok(())
}
fn remove_tree(path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if meta.is_dir() && !meta.file_type().is_symlink() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}
pub fn move_path(from: &Path, to: &Path, ops: &dyn MoveOps) -> Result<()> {
    if let Some(parent) = to.parent() {
        fs::create_dir_all(parent)?;
    }
    let existed = to.exists();
    match ops.rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::CrossesDevices => {
            if let Err(e) = ops.copy(from, to) {
                if !existed {
                    let _ = remove_tree(to);
                }
                return Err(e.into());
            }
            remove_tree(from)?;
            Ok(())
        }
        Err(e) => Err(e.into()),
    }
}
fn real_through_parents(path: &Path) -> PathBuf {
    if let Ok(real) = fs::canonicalize(path) {
        return real;
    }
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) => real_through_parents(parent).join(name),
        _ => path.into(),
    }
}
fn unregister(gitdir: &Path, inside: &dyn Fn(&Path) -> bool) -> Result<()> {
    let recorded = fs::read_to_string(gitdir.join("gitdir"))?;
    let recorded = trim(&recorded);
    let points = normalize(&gitdir.join(recorded));
    if !inside(&points) && !inside(&real_through_parents(&points)) {
        return Err(Error::new(
            500,
            format!(
                "not removing {}: it names {recorded}, outside the archived home",
                gitdir.display()
            ),
        ));
    }
    if gitdir.join("locked").exists() {
        return Err(Error::new(
            500,
            format!("not removing {}: the worktree is locked", gitdir.display()),
        ));
    }
    fs::remove_dir_all(gitdir)?;
    Ok(())
}
pub struct Extra {
    pub from: PathBuf,
    pub name: String,
}
pub struct Input<'a> {
    pub home: &'a Path,
    pub archive_root: &'a Path,
    pub agent: Value,
    pub transcript: Option<&'a Path>,
    pub extras: &'a [Extra],
    pub now: i64,
    pub git: &'a dyn Git,
    pub moves: &'a dyn MoveOps,
}
pub fn archive(input: &Input<'_>) -> Result<Option<Value>> {
    let no_home = !input.home.exists();
    if no_home
        && !input.transcript.is_some_and(Path::exists)
        && !input.extras.iter().any(|e| e.from.exists())
    {
        return Ok(None);
    }
    let found = if no_home {
        vec![]
    } else {
        find_worktrees(input.home, 50_000)
    };
    let found = found
        .into_iter()
        .map(|w| {
            let dirty = input
                .git
                .run(&["status".into(), "--porcelain".into()], &w.dir)
                .map(|s| !trim(&s).is_empty())
                .unwrap_or(true);
            let branch = input
                .git
                .run(
                    &["rev-parse".into(), "--abbrev-ref".into(), "HEAD".into()],
                    &w.dir,
                )
                .ok()
                .and_then(|s| super::homes::nonempty(trim(&s).into()));
            let common = common_dir(&w.gitdir);
            (w, dirty, branch, common)
        })
        .collect::<Vec<_>>();
    let home = normalize(input.home);
    let real_home = if no_home {
        home.clone()
    } else {
        fs::canonicalize(input.home)?
    };
    let dir = archive_dir(
        input.archive_root,
        input.agent["id"].as_str().unwrap_or(""),
        input.agent["name"].as_str().unwrap_or(""),
        input.now,
    )?;
    if no_home {
        fs::create_dir_all(&dir)?;
    } else {
        move_path(input.home, &dir, input.moves)?;
    }
    // Nothing after the move throws: record individual failures so the agent can be removed safely.
    let inside = |p: &Path| p.starts_with(&real_home) || p.starts_with(&home);
    let remap = |p: &Path| {
        if let Ok(rel) = p
            .strip_prefix(&real_home)
            .or_else(|_| p.strip_prefix(&home))
        {
            dir.join(rel)
        } else {
            p.into()
        }
    };
    let mut worktrees = vec![];
    for (w, dirty, branch, common) in found {
        let rel = w.dir.strip_prefix(input.home).unwrap_or(&w.dir);
        let moved = dir.join(rel);
        let own_repo = inside(&common);
        let repo = if common.file_name().is_some_and(|s| s == ".git") {
            common.parent().unwrap_or(&common)
        } else {
            &common
        };
        let mut record = json!({"path":rel,"repo":remap(repo),"branch":branch,"dirty":dirty});
        let result = (|| {
            if own_repo {
                fs::write(
                    moved.join(".git"),
                    format!("gitdir: {}\n", remap(&w.gitdir).display()),
                )?;
            }
            if dirty || own_repo {
                input.git.run(
                    &[
                        "worktree".into(),
                        "repair".into(),
                        moved.to_string_lossy().into(),
                    ],
                    &remap(&common),
                )?;
            } else {
                unregister(&w.gitdir, &inside)?;
            }
            Ok::<_, Error>(())
        })();
        match result {
            Ok(()) => {
                record["action"] = json!(if dirty || own_repo {
                    "repaired"
                } else {
                    "unregistered"
                })
            }
            Err(e) => {
                record["action"] = json!("failed");
                record["error"] = slice(&e.message, 300).into();
            }
        }
        worktrees.push(record);
    }
    let transcript_error = input
        .transcript
        .filter(|p| p.exists())
        .and_then(|p| copy_exclusive(p, &dir.join(ARCHIVE_TRANSCRIPT)).err())
        .map(|e| slice(&e.to_string(), 300));
    let mut extras = vec![];
    for extra in input.extras {
        if !extra.from.exists() {
            continue;
        }
        let base = Path::new(&extra.name)
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("extra");
        let rel = Path::new(ARCHIVE_EXTRAS).join(base);
        match move_path(&extra.from,&dir.join(&rel),input.moves){Ok(())=>extras.push(json!({"name":extra.name,"path":rel,"action":"moved"})),Err(e)=>extras.push(json!({"name":extra.name,"path":extra.from,"action":"failed","error":slice(&e.message,300)}))}
    }
    let mut record = input.agent.clone();
    record["archivedAt"] = chrono::DateTime::from_timestamp_millis(input.now)
        .unwrap()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
        .into();
    record["dir"] = json!(dir);
    record["worktrees"] = json!(worktrees);
    record["extras"] = json!(extras);
    if let Some(e) = transcript_error {
        record["transcriptError"] = e.into();
    }
    if no_home {
        record["noHome"] = true.into();
    }
    let mut meta = record.clone();
    meta.as_object_mut().unwrap().shift_remove("dir");
    let saved = serde_json::to_vec_pretty(&meta)
        .map_err(Error::from)
        .and_then(|bytes| fs::write(dir.join(ARCHIVE_META), bytes).map_err(Error::from));
    if let Err(e) = saved {
        record["metaError"] = slice(&e.message, 300).into();
    }
    Ok(Some(record))
}
pub fn list(root: &Path) -> Vec<Value> {
    let mut out = vec![];
    if let Ok(entries) = fs::read_dir(root) {
        for entry in entries.flatten() {
            if let Ok(mut v) =
                serde_json::from_str::<Value>(&read(&entry.path().join(ARCHIVE_META)))
            {
                if v.is_object() {
                    v["dir"] = json!(entry.path());
                    out.push(v);
                }
            }
        }
    }
    out.sort_by(|a, b| {
        b["archivedAt"]
            .as_str()
            .unwrap_or("")
            .cmp(a["archivedAt"].as_str().unwrap_or(""))
    });
    out
}
