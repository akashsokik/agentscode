//! server/storageCleanup.ts in Rust (ACH-385): the storage cleanup podcode-core answers under
//! core=rust. Candidates are build outputs in an idle agent's own workspace and its merged, clean
//! linked worktree; a cleanup re-checks each one, keeps a backup (a backup ref for a worktree, a
//! move into backups/ for an output) and a manifest before anything goes, and lets Git remove a
//! worktree without --force; emptying backups takes only finished storage-cleanup backups.
//!
//! TypeScript's safety rules hold here as there: nothing under the data directory is reached through
//! a symlink; original project folders, busy agents' roots and the running app are never touched;
//! git runs with the repository's hooks, fsmonitor and (for status and worktree removal) filters
//! disabled, so no program the repository chose runs in PodCode. testdata/storage_cleanup/oracle.mjs
//! records what TypeScript answers and leaves behind; cleanup_tests.rs replays it.
//!
//! Blocking: the callers run it on a blocking thread. Windows: a candidate's identity needs the
//! directory's device and inode, which stable Rust does not give there, so nothing is a candidate
//! and nothing is removed (fails closed); emptying backups works everywhere.

use super::protection::Protection;
use podcode_core::js::js_num;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

/// An agent as the cleanup reads it.
#[derive(Debug, Clone)]
pub struct Owner {
    pub id: String,
    pub name: String,
    pub home: PathBuf,
    pub status: String,
    pub worktree: Option<WorktreeRef>,
}

#[derive(Debug, Clone)]
pub struct WorktreeRef {
    pub path: PathBuf,
    pub cwd: PathBuf,
    pub branch: String,
    pub repo_root: PathBuf,
    pub git_dir: PathBuf,
}

type Agents = Arc<dyn Fn() -> Vec<Owner> + Send + Sync>;
type Projects = Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>;

/// StorageCleanupDeps: the data directory, the running app, and the agents and projects as they are
/// now (read again at each check, as TypeScript's are).
#[derive(Clone)]
pub struct Deps {
    pub data_dir: PathBuf,
    pub desktop_executable: Option<PathBuf>,
    pub agents: Agents,
    pub projects: Projects,
    /// More environment for the cleanup's own git (tests isolate it from the user's config).
    pub git_env: Vec<(String, String)>,
}

/// An answer that is not a result: TypeScript's HttpError (status, message).
pub type Refusal = (u16, String);

const OUTPUT_NAMES: [&str; 4] = ["node_modules", "dist", "out", ".vite"];
const GIT_FLAGS: [&str; 10] = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false", "-c", "diff.submodule=short", "-c", "status.submoduleSummary=false"];
const GIT_EXTRA: [(&str, &str); 3] = [("GIT_OPTIONAL_LOCKS", "0"), ("GIT_TERMINAL_PROMPT", "0"), ("GIT_LITERAL_PATHSPECS", "1")];
/// server/envHygiene.ts GIT_REPO_ENV: settings that would point git at another repository.
const GIT_REPO_ENV: [&str; 4] = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"];
const GIT_TIMEOUT: Duration = Duration::from_secs(120);
const GIT_MAX_OUTPUT: usize = 16 * 1024 * 1024;

fn is_output(name: &str) -> bool {
    OUTPUT_NAMES.contains(&name) || name.strip_prefix("build-").is_some_and(|rest| !rest.is_empty())
}

fn is_backup_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("storage-cleanup-") else { return false };
    let bytes = rest.as_bytes();
    bytes.len() == 13 + 1 + 16 && bytes[..13].iter().all(u8::is_ascii_digit) && bytes[13] == b'-' && bytes[14..].iter().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(b))
}

// ---- paths, as Node's path module and fs read them ------------------------------------------------

/// path.resolve for an absolute path: `.` and `..` folded, no filesystem access. On Windows the drive
/// or share stays (`C:\`, `\\?\C:\`), as Node's win32 resolve keeps it: without it a data dir on C:
/// named a folder on the current drive instead (ACH-414). A path with no root is taken from `/`, as before.
fn resolve(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in p.components() {
        match part {
            Component::Prefix(_) | Component::RootDir => out.push(part.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(n) => out.push(n),
        }
    }
    if out.has_root() {
        out
    } else {
        Path::new("/").join(out)
    }
}

/// path.relative(root, file) for resolved paths, with `/` between parts.
fn relative(root: &Path, file: &Path) -> String {
    let (root, file) = (resolve(root), resolve(file));
    let a: Vec<_> = root.components().collect();
    let b: Vec<_> = file.components().collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let ups = std::iter::repeat_n("..".to_string(), a.len() - common);
    let downs = b[common..].iter().map(|c| c.as_os_str().to_string_lossy().into_owned());
    ups.chain(downs).collect::<Vec<_>>().join("/")
}

fn within(root: &Path, file: &Path) -> bool {
    let rel = relative(root, file);
    !rel.is_empty() && rel != ".." && !rel.starts_with("../") && !Path::new(&rel).is_absolute()
}

/// Inspect every component below the trusted data directory, never a symlink's target.
fn safe(root: &Path, file: &Path) -> Result<fs::Metadata, String> {
    if !within(root, file) {
        return Err("Path is outside the data directory.".into());
    }
    let mut current = root.to_path_buf();
    let mut stat = fs::symlink_metadata(root).map_err(|e| e.to_string())?;
    if !stat.is_dir() || stat.file_type().is_symlink() {
        return Err("The data directory is not a real directory.".into());
    }
    for segment in relative(root, file).split('/') {
        current.push(segment);
        stat = fs::symlink_metadata(&current).map_err(|e| e.to_string())?;
        if stat.file_type().is_symlink() {
            return Err("Symlink paths are excluded.".into());
        }
    }
    Ok(stat)
}

fn directory(root: &Path, file: &Path) -> bool {
    safe(root, file).is_ok_and(|s| s.is_dir())
}

fn regular(root: &Path, file: &Path) -> bool {
    safe(root, file).is_ok_and(|s| s.is_file())
}

/// Logical file bytes, like the storage scan. Links are neither counted nor followed.
fn bytes(file: &Path, reject_repositories: bool) -> Result<f64, String> {
    let stat = fs::symlink_metadata(file).map_err(|e| e.to_string())?;
    if stat.file_type().is_symlink() {
        return Ok(0.0);
    }
    if stat.is_file() {
        return Ok(stat.len() as f64);
    }
    if !stat.is_dir() {
        return Err("Unsupported filesystem entry.".into());
    }
    let mut total = 0.0;
    for entry in fs::read_dir(file).map_err(|e| e.to_string())? {
        let name = entry.map_err(|e| e.to_string())?.file_name();
        if reject_repositories && name == ".git" {
            return Err("Build output contains a repository or worktree; it is not disposable.".into());
        }
        total += bytes(&file.join(name), reject_repositories)?;
    }
    Ok(total)
}

/// fs.readdirSync's order: libuv's scandir sorts names with strcmp.
fn sorted_dir(dir: &Path) -> std::io::Result<Vec<fs::DirEntry>> {
    let mut entries = fs::read_dir(dir)?.collect::<std::io::Result<Vec<_>>>()?;
    entries.sort_by(|a, b| a.file_name().as_encoded_bytes().cmp(b.file_name().as_encoded_bytes()));
    Ok(entries)
}

/// `!value` in JavaScript.
fn falsy(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::Bool(b) => !b,
        Value::Number(n) => n.as_f64().is_none_or(|x| x == 0.0 || x.is_nan()),
        Value::String(s) => s.is_empty(),
        _ => false,
    }
}

fn realpath(p: &Path) -> Result<PathBuf, String> {
    fs::canonicalize(p).map_err(|e| e.to_string())
}

fn same_path(a: &Path, b: &Path) -> Result<bool, String> {
    Ok(realpath(a)? == realpath(b)?)
}

// ---- owners and roots ----------------------------------------------------------------------------------

/// A configured data directory may itself be a link; links below that boundary stay forbidden.
fn canonical(deps: &Deps) -> Result<Deps, String> {
    let configured = resolve(&deps.data_dir);
    let data_dir = realpath(&configured)?;
    let map = {
        let (configured, data_dir) = (configured.clone(), data_dir.clone());
        move |file: &Path| {
            let absolute = resolve(file);
            if absolute == configured || within(&configured, &absolute) {
                let rel = relative(&configured, &absolute);
                if rel.is_empty() { data_dir.clone() } else { data_dir.join(rel) }
            } else {
                absolute
            }
        }
    };
    let (agents, projects) = (deps.agents.clone(), deps.projects.clone());
    let map_agents = map.clone();
    Ok(Deps {
        data_dir,
        desktop_executable: deps.desktop_executable.clone(),
        git_env: deps.git_env.clone(),
        agents: Arc::new(move || {
            agents()
                .into_iter()
                .map(|o| Owner {
                    home: map_agents(&o.home),
                    worktree: o.worktree.map(|w| WorktreeRef { path: map_agents(&w.path), cwd: map_agents(&w.cwd), repo_root: map_agents(&w.repo_root), git_dir: map_agents(&w.git_dir), branch: w.branch }),
                    ..o
                })
                .collect()
        }),
        // Declared original-folder aliases canonicalized for protection only; never scanned.
        projects: Arc::new(move || projects().into_iter().map(|p| { let declared = map(&p); realpath(&declared).unwrap_or(declared) }).collect()),
    })
}

fn private_root(data_dir: &Path, owner: &Owner) -> Option<PathBuf> {
    let id = &owner.id;
    if id.is_empty() || id.contains('/') || id == "." || id == ".." {
        return None;
    }
    let home = data_dir.join("agents").join(id);
    (resolve(&owner.home) == home).then(|| home.join("workspace"))
}

fn roots(data_dir: &Path, owner: &Owner) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(workspace) = private_root(data_dir, owner) {
        out.push(workspace);
    }
    if let Some(w) = &owner.worktree {
        if within(&data_dir.join("worktrees"), &resolve(&w.path)) {
            out.push(resolve(&w.path));
        }
    }
    out
}

fn busy(owner: &Owner) -> bool {
    owner.status == "working" || owner.status == "waiting"
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Worktree,
    BuildOutput,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Worktree => "worktree",
            Kind::BuildOutput => "build-output",
        }
    }
}

#[derive(Debug, Clone)]
struct Item {
    id: String,
    agent_id: String,
    kind: Kind,
    label: String,
    rel_path: String,
    bytes: f64,
    reason: &'static str,
    absolute: PathBuf,
    root: PathBuf,
}

impl Item {
    fn candidate(&self) -> Value {
        json!({ "id": self.id, "agentId": self.agent_id, "kind": self.kind.as_str(), "label": self.label, "relPath": self.rel_path, "bytes": js_num(self.bytes), "reason": self.reason })
    }
}

fn owner_check(item: &Item, deps: &Deps) -> Result<Owner, String> {
    let owners = (deps.agents)();
    let data_dir = resolve(&deps.data_dir);
    let owner = owners.iter().find(|o| o.id == item.agent_id).cloned();
    let Some(owner) = owner.filter(|o| roots(&data_dir, o).contains(&item.root)) else { return Err("This root is no longer assigned to that agent.".into()) };
    if busy(&owner) {
        return Err("The agent is working or waiting.".into());
    }
    for agent in owners.iter().filter(|o| busy(o)) {
        if roots(&data_dir, agent).iter().any(|root| *root == item.absolute || within(root, &item.absolute) || within(&item.absolute, root)) {
            return Err("A working agent uses this root.".into());
        }
    }
    for project in (deps.projects)() {
        let original = resolve(&project);
        if original == item.absolute || within(&original, &item.absolute) || within(&item.absolute, &original) {
            return Err("Original project folders are excluded.".into());
        }
    }
    if !safe(&data_dir, &item.absolute)?.is_dir() {
        return Err("The candidate is no longer a directory.".into());
    }
    Ok(owner)
}

fn check_before_removal(item: &Item, deps: &Deps, protection: &Protection) -> Result<(), String> {
    if let Some(reason) = protection.check(&item.absolute, &item.root) {
        return Err(reason.into());
    }
    owner_check(item, deps).map(|_| ())
}

/// The candidate's id: the sha256 of JSON.stringify([kind, agentId, relPath, dev, ino]), the device
/// and inode as JavaScript numbers.
#[cfg_attr(not(unix), allow(dead_code))] // no inode off Unix: nothing is a candidate there
pub fn identity_of(kind: &str, agent_id: &str, rel_path: &str, dev: f64, ino: f64) -> String {
    let text = serde_json::to_string(&json!([kind, agent_id, rel_path, js_num(dev), js_num(ino)])).unwrap_or_default();
    Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(unix)]
fn identity(data_dir: &Path, file: &Path, agent_id: &str, kind: Kind) -> Result<String, String> {
    use std::os::unix::fs::MetadataExt;
    let stat = safe(data_dir, file)?;
    Ok(identity_of(kind.as_str(), agent_id, &relative(data_dir, file), stat.dev() as f64, stat.ino() as f64))
}

#[cfg(not(unix))]
fn identity(_data_dir: &Path, _file: &Path, _agent_id: &str, _kind: Kind) -> Result<String, String> {
    Err("Directory identity is not available on this platform.".into())
}

// ---- git -----------------------------------------------------------------------------------------------

struct GitOut {
    ok: bool,
    stdout: String,
    stderr: String,
    code: Option<i32>,
}

fn exec_git(cwd: &Path, args: &[String], deps: &Deps) -> GitOut {
    let mut command = Command::new("git");
    command.args(GIT_FLAGS).args(args).current_dir(cwd).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for name in GIT_REPO_ENV {
        command.env_remove(name);
    }
    command.envs(GIT_EXTRA);
    command.envs(deps.git_env.iter().map(|(k, v)| (k.as_str(), v.as_str())));
    let failed = |message: String| GitOut { ok: false, stdout: String::new(), stderr: message, code: None };
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(err) => return failed(err.to_string()),
    };
    let reader = |stream: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut stream) = stream {
                let _ = stream.by_ref().take(GIT_MAX_OUTPUT as u64 + 1).read_to_end(&mut buf);
            }
            buf
        })
    };
    let out = reader(child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>));
    let err = reader(child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>));
    let deadline = Instant::now() + GIT_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let (stdout, stderr) = (out.join().unwrap_or_default(), err.join().unwrap_or_default());
    if stdout.len() > GIT_MAX_OUTPUT || stderr.len() > GIT_MAX_OUTPUT {
        return failed("stdout maxBuffer length exceeded".into());
    }
    let (stdout, stderr) = (String::from_utf8_lossy(&stdout).into_owned(), String::from_utf8_lossy(&stderr).into_owned());
    match status {
        Some(status) => GitOut { ok: status.success(), code: status.code(), stdout, stderr },
        None => GitOut { ok: false, code: None, stdout, stderr },
    }
}

/// gitRun: status, and a worktree's removal (which checks the files for changes), run with every
/// configured filter driver blanked, so no clean or process filter the repository chose runs; when
/// the config cannot be read they do not run at all.
fn git_run(cwd: &Path, args: &[&str], deps: &Deps) -> GitOut {
    let args: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let removal = args.first().map(String::as_str) == Some("worktree") && args.get(1).map(String::as_str) == Some("remove");
    if args.first().map(String::as_str) != Some("status") && !removal {
        return exec_git(cwd, &args, deps);
    }
    let filters = exec_git(cwd, &["config", "--includes", "--null", "--name-only", "--get-regexp", "^filter\\."].map(String::from), deps);
    if !filters.ok && filters.code != Some(1) {
        return filters;
    }
    let mut drivers: Vec<String> = Vec::new();
    for key in filters.stdout.split('\0').filter(|k| !k.is_empty()) {
        let driver = key.rfind('.').map(|i| key[..i].to_string()).unwrap_or_default();
        if !drivers.contains(&driver) {
            drivers.push(driver);
        }
    }
    let overrides: Vec<String> = drivers.iter().flat_map(|d| ["-c".into(), format!("{d}.clean="), "-c".into(), format!("{d}.process="), "-c".into(), format!("{d}.required=false")]).collect();
    if removal {
        return exec_git(cwd, &[overrides, args].concat(), deps);
    }
    // A submodule has its own program config: never recurse into one.
    let status = [overrides, vec!["status".into(), "--ignore-submodules=all".into()], args[1..].to_vec()].concat();
    exec_git(cwd, &status, deps)
}

fn git(cwd: &Path, args: &[&str], deps: &Deps) -> Result<String, String> {
    let out = git_run(cwd, args, deps);
    if !out.ok {
        let text = if !out.stderr.is_empty() { out.stderr } else if !out.stdout.is_empty() { out.stdout } else { "Git refused the operation.".into() };
        return Err(js_slice(text.trim(), 500));
    }
    Ok(out.stdout.trim().to_string())
}

/// `.slice(0, n)` by UTF-16 code units.
fn js_slice(text: &str, n: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in text.chars() {
        units += c.len_utf16();
        if units > n {
            break;
        }
        out.push(c);
    }
    out
}

fn no_submodules(cwd: &Path, deps: &Deps) -> Result<(), String> {
    if cwd.join(".gitmodules").exists() || git(cwd, &["ls-files", "--stage", "-z"], deps)?.split('\0').any(|e| e.starts_with("160000 ")) {
        return Err("Repositories with submodules require manual cleanup.".into());
    }
    for flag in ["--git-dir", "--git-common-dir"] {
        let dir = git(cwd, &["rev-parse", "--path-format=absolute", flag], deps)?;
        if Path::new(&dir).join("modules").exists() {
            return Err("Repositories with registered submodules require manual cleanup.".into());
        }
    }
    Ok(())
}

struct WorktreeState {
    head: String,
    branch: String,
    repo_root: PathBuf,
}

fn worktree_state(item: &Item, deps: &Deps) -> Result<WorktreeState, String> {
    let owner = owner_check(item, deps)?;
    let data_dir = resolve(&deps.data_dir);
    let Some(worktree) = owner.worktree.filter(|w| resolve(&w.path) == item.absolute && regular(&data_dir, &item.absolute.join(".git"))) else {
        return Err("Only an assigned linked worktree can be removed.".into());
    };
    let top = git(&item.absolute, &["rev-parse", "--show-toplevel"], deps)?;
    if !same_path(Path::new(&top), &item.absolute)? {
        return Err("The worktree root changed.".into());
    }
    let common = resolve(&item.absolute.join(git(&item.absolute, &["rev-parse", "--git-common-dir"], deps)?));
    let original_common = resolve(&worktree.repo_root.join(git(&worktree.repo_root, &["rev-parse", "--git-common-dir"], deps)?));
    if !same_path(&common, &original_common)? || !same_path(&common, &worktree.git_dir)? {
        return Err("The worktree repository changed.".into());
    }
    let branch = git(&item.absolute, &["branch", "--show-current"], deps)?;
    if branch.is_empty() || branch == "main" || branch != worktree.branch {
        return Err("The worktree branch changed or is main/detached.".into());
    }
    let head = git(&item.absolute, &["rev-parse", "--verify", "HEAD^{commit}"], deps)?;
    git(&item.absolute, &["merge-base", "--is-ancestor", &head, "refs/heads/main"], deps)?;
    no_submodules(&item.absolute, deps)?;
    // Ignored files (for example .env) are not recoverable from a Git ref either.
    if !git(&item.absolute, &["status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching"], deps)?.is_empty() {
        return Err("The worktree has modified, untracked or ignored files.".into());
    }
    owner_check(item, deps)?;
    Ok(WorktreeState { head, branch, repo_root: worktree.repo_root })
}

fn build_output_check(item: &Item, deps: &Deps) -> Result<(), String> {
    owner_check(item, deps)?;
    let data_dir = resolve(&deps.data_dir);
    if !item.absolute.file_name().is_some_and(|n| is_output(&n.to_string_lossy())) {
        return Err("Not a recognised build output.".into());
    }
    let mut current = item.absolute.parent().map(Path::to_path_buf).unwrap_or_default();
    let mut repo = None;
    loop {
        let marker = current.join(".git");
        match fs::symlink_metadata(&marker) {
            Ok(_) => {
                safe(&data_dir, &marker)?; // a symlink .git is never followed
                if !same_path(Path::new(&git(&current, &["rev-parse", "--show-toplevel"], deps)?), &current)? {
                    return Err("The repository root changed.".into());
                }
                repo = Some(current.clone());
                break;
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.to_string()),
        }
        if current == item.root {
            break;
        }
        current = current.parent().map(Path::to_path_buf).unwrap_or_default();
    }
    if let Some(repo) = repo {
        no_submodules(&repo, deps)?;
        if !git(&repo, &["status", "--porcelain=v1", "--untracked-files=all"], deps)?.is_empty() {
            return Err("The workspace repository is dirty.".into());
        }
        if !git(&repo, &["ls-files", "-z", "--", &relative(&repo, &item.absolute)], deps)?.is_empty() {
            return Err("Tracked files are not disposable build outputs.".into());
        }
    } else if !regular(&data_dir, &item.absolute.parent().unwrap_or(Path::new("/")).join("package.json")) {
        return Err("No Git repository or adjacent package.json.".into());
    } else if git_run(&item.root, &["rev-parse", "--show-toplevel"], deps).ok {
        return Err("The repository root is outside the assigned workspace.".into());
    }
    owner_check(item, deps).map(|_| ())
}

fn eligible(item: &Item, deps: &Deps) -> Result<(), String> {
    if identity(&resolve(&deps.data_dir), &item.absolute, &item.agent_id, item.kind)? != item.id {
        return Err("The directory was replaced.".into());
    }
    match item.kind {
        Kind::Worktree => worktree_state(item, deps).map(|_| ()),
        Kind::BuildOutput => build_output_check(item, deps),
    }
}

fn discover(deps: &Deps, mut skipped: Option<&mut HashMap<String, String>>) -> Vec<Item> {
    let protection = Protection::new(deps.desktop_executable.as_deref());
    let data_dir = resolve(&deps.data_dir);
    let mut result = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut add = |owner: &Owner, root: &Path, absolute: &Path, kind: Kind, skipped: &mut Option<&mut HashMap<String, String>>| -> Result<(), String> {
        if seen.contains(absolute) {
            return Ok(());
        }
        let mut item = Item {
            id: identity(&data_dir, absolute, &owner.id, kind)?,
            agent_id: owner.id.clone(),
            kind,
            label: match kind {
                Kind::Worktree => format!("{}: {}", owner.name, owner.worktree.as_ref().map(|w| w.branch.as_str()).unwrap_or_default()),
                Kind::BuildOutput => format!("{}: {}", owner.name, absolute.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()),
            },
            rel_path: relative(&data_dir, absolute),
            bytes: 0.0,
            reason: match kind {
                Kind::Worktree => "Clean branch merged into main; a backup ref is kept.",
                Kind::BuildOutput => "Build output; moved to backups, freeing no space until backups are emptied. Refresh afterward for merged worktrees blocked by ignored outputs.",
            },
            absolute: absolute.to_path_buf(),
            root: root.to_path_buf(),
        };
        if let Some(reason) = protection.check(absolute, root) {
            if let Some(map) = skipped.as_deref_mut() {
                map.insert(item.id.clone(), reason.to_string());
            }
            return Ok(());
        }
        eligible(&item, deps)?;
        item.bytes = bytes(absolute, kind == Kind::BuildOutput)?;
        seen.insert(absolute.to_path_buf());
        result.push(item);
        Ok(())
    };
    for owner in (deps.agents)() {
        if busy(&owner) {
            continue;
        }
        for root in roots(&data_dir, &owner) {
            if !directory(&data_dir, &root) {
                continue;
            }
            if owner.worktree.as_ref().is_some_and(|w| resolve(&w.path) == root) {
                // A candidate must pass every check; unreadable or changing trees are excluded.
                let _ = add(&owner, &root, &root, Kind::Worktree, &mut skipped);
            }
            // Depth first, in name order, as TypeScript's recursive walk visits them.
            fn walk(dir: &Path, data_dir: &Path, visit: &mut dyn FnMut(&Path, bool)) -> std::io::Result<()> {
                for entry in sorted_dir(dir)? {
                    let ty = entry.file_type()?;
                    let name = entry.file_name();
                    if !ty.is_dir() || ty.is_symlink() || name == ".git" {
                        continue;
                    }
                    let file = dir.join(&name);
                    if !directory(data_dir, &file) {
                        continue;
                    }
                    if is_output(&name.to_string_lossy()) {
                        visit(&file, true);
                    } else {
                        visit(&file, false);
                        walk(&file, data_dir, visit)?;
                    }
                }
                Ok(())
            }
            let mut outputs: Vec<PathBuf> = Vec::new();
            let _ = walk(&root, &data_dir, &mut |file, output| {
                if output {
                    outputs.push(file.to_path_buf());
                }
            });
            for file in outputs {
                let _ = add(&owner, &root, &file, Kind::BuildOutput, &mut skipped);
            }
        }
    }
    result
}

/// GET /api/storage/cleanup/candidates.
pub fn list_candidates(deps: &Deps) -> Result<Value, String> {
    let deps = canonical(deps)?;
    Ok(Value::Array(discover(&deps, None).iter().map(Item::candidate).collect()))
}

/// Serializes destructive requests, emptying backups included, per data directory.
fn exclusive<T>(deps: &Deps, operation: impl FnOnce() -> T) -> T {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();
    let lock = LOCKS.get_or_init(Default::default).lock().unwrap().entry(resolve(&deps.data_dir)).or_default().clone();
    let _held = lock.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    operation()
}

fn mkdir_safe(data_dir: &Path, dir: &Path) -> Result<(), String> {
    if dir.exists() {
        if !safe(data_dir, dir)?.is_dir() {
            return Err("Backup path is not a real directory.".into());
        }
        return Ok(());
    }
    if !within(data_dir, dir) {
        return Err("Backup path escapes the data directory.".into());
    }
    let parent = dir.parent().unwrap_or(Path::new("/"));
    if parent != data_dir {
        mkdir_safe(data_dir, parent)?;
    } else if fs::symlink_metadata(data_dir).map_err(|e| e.to_string())?.file_type().is_symlink() {
        return Err("Symlink data directory.".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().mode(0o700).create(dir).map_err(|e| e.to_string())?;
    }
    #[cfg(not(unix))]
    fs::create_dir(dir).map_err(|e| e.to_string())?;
    safe(data_dir, dir).map(|_| ())
}

fn random_hex(n: usize) -> String {
    let mut bytes = vec![0u8; n];
    getrandom::fill(&mut bytes).expect("the operating system's random source");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn now_ms() -> u128 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0)
}

struct Run {
    data_dir: PathBuf,
    backup_dir: Option<PathBuf>,
    manifest: Vec<Map<String, Value>>,
}

impl Run {
    fn save(&mut self) -> Result<(), String> {
        let dir = match &self.backup_dir {
            Some(dir) => dir.clone(),
            None => {
                let dir = self.data_dir.join("backups").join(format!("storage-cleanup-{}-{}", now_ms(), random_hex(8)));
                self.backup_dir = Some(dir.clone());
                mkdir_safe(&self.data_dir, &dir)?;
                dir
            }
        };
        safe(&self.data_dir, &dir)?;
        let manifest = json!({ "version": 1, "kind": "podcode-storage-cleanup", "items": self.manifest.iter().cloned().map(Value::Object).collect::<Vec<_>>() });
        let temporary = dir.join(format!("manifest-{}.tmp", random_hex(8)));
        let text = serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?;
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        std::io::Write::write_all(&mut options.open(&temporary).map_err(|e| e.to_string())?, text.as_bytes()).map_err(|e| e.to_string())?;
        fs::rename(&temporary, dir.join("manifest.json")).map_err(|e| e.to_string())
    }

    /// Records an item's outcome; a failed write leaves its 'pending' record, which keeps emptying away.
    fn outcome(&mut self, index: usize, state: &str, reason: Option<&str>) {
        podcode_core::js::set(&mut self.manifest[index], "outcome", json!(state));
        if let Some(reason) = reason {
            podcode_core::js::set(&mut self.manifest[index], "reason", json!(reason));
        }
        if let Err(err) = self.save() {
            eprintln!("[storage-cleanup] Could not record backup outcome. {err}");
        }
    }
}

fn valid_ids(ids: &Value) -> Option<Vec<String>> {
    let list = ids.as_array()?;
    if list.len() > 500 {
        return None;
    }
    list.iter().map(|id| id.as_str().filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))).map(str::to_string)).collect()
}

/// POST /api/storage/cleanup's work: the selected candidates, each re-checked, backed up and removed
/// or moved. Err: a refusal of the whole request.
pub fn cleanup(ids: &Value, deps: &Deps) -> Result<Value, Refusal> {
    let Some(ids) = valid_ids(ids) else { return Err((400, "Choose at most 500 candidate ids from the cleanup list.".into())) };
    let deps = canonical(deps).map_err(|e| (500, e))?;
    Ok(exclusive(&deps, || run_cleanup(&ids, &deps)))
}

fn run_cleanup(ids: &[String], deps: &Deps) -> Value {
    #[cfg(all(test, unix))]
    use tests::race_fs as fs;
    let data_dir = resolve(&deps.data_dir);
    let mut protected_ids = HashMap::new();
    let available: HashMap<String, Item> = discover(deps, Some(&mut protected_ids)).into_iter().map(|i| (i.id.clone(), i)).collect();
    let mut run = Run { data_dir: data_dir.clone(), backup_dir: None, manifest: Vec::new() };
    let (mut removed, mut skipped, mut freed) = (Vec::new(), Vec::new(), 0.0);
    let removal_protection = Protection::new(deps.desktop_executable.as_deref());
    let mut done: HashSet<&str> = HashSet::new();
    for id in ids {
        if !done.insert(id.as_str()) {
            continue;
        }
        let Some(item) = available.get(id) else {
            let reason = protected_ids.get(id).cloned().unwrap_or_else(|| "No longer eligible or no longer exists; refresh the cleanup list.".into());
            skipped.push(json!({ "id": id, "reason": reason }));
            continue;
        };
        let mut entry: Option<usize> = None;
        let mut persisted = false;
        let mut quarantined = false;
        let attempt = (|| -> Result<f64, String> {
            eligible(item, deps)?;
            let mut measured = bytes(&item.absolute, item.kind == Kind::BuildOutput)?;
            if item.kind == Kind::Worktree {
                let state = worktree_state(item, deps)?;
                let mut backup_ref = format!("refs/heads/backup/{}", state.branch);
                let existing = git_run(&state.repo_root, &["show-ref", "--verify", "--hash", &backup_ref], deps);
                let existing_head = existing.stdout.trim().to_string();
                if existing.ok && existing_head != state.head {
                    backup_ref.push_str(&format!("-storage-cleanup-{}", random_hex(8)));
                }
                // CAS: never replace an earlier backup, even if another process races this request.
                let old = if existing.ok && existing_head == state.head { state.head.clone() } else { "0".repeat(state.head.len()) };
                git(&state.repo_root, &["update-ref", &backup_ref, &state.head, &old], deps)?;
                let mut record = Map::new();
                for (k, v) in [
                    ("id", json!(id)),
                    ("kind", json!(item.kind.as_str())),
                    ("relPath", json!(item.rel_path)),
                    ("bytes", js_num(measured)),
                    ("head", json!(state.head)),
                    ("branch", json!(state.branch)),
                    ("repoRoot", json!(state.repo_root)),
                    ("backupRef", json!(backup_ref)),
                    ("outcome", json!("pending")),
                ] {
                    record.insert(k.into(), v);
                }
                run.manifest.push(record);
                entry = Some(run.manifest.len() - 1);
                run.save()?;
                persisted = true;
                let after = worktree_state(item, deps)?;
                if after.head != state.head {
                    return Err("The worktree HEAD changed during backup.".into());
                }
                measured = bytes(&item.absolute, false)?;
                check_before_removal(item, deps, &removal_protection)?;
                if identity(&data_dir, &item.absolute, &item.agent_id, item.kind)? != item.id {
                    return Err("The worktree directory was replaced.".into());
                }
                // No --force: Git remains the last check on changes or a locked worktree.
                git(&state.repo_root, &["worktree", "remove", &item.absolute.to_string_lossy()], deps)?;
                freed += measured;
            } else {
                let mut record = Map::new();
                for (k, v) in [("id", json!(id)), ("kind", json!(item.kind.as_str())), ("relPath", json!(item.rel_path)), ("bytes", js_num(measured)), ("outcome", json!("pending"))] {
                    record.insert(k.into(), v);
                }
                run.manifest.push(record);
                entry = Some(run.manifest.len() - 1);
                run.save()?;
                persisted = true;
                let destination = run.backup_dir.clone().unwrap_or_default().join(&item.rel_path);
                mkdir_safe(&data_dir, destination.parent().unwrap_or(Path::new("/")))?;
                eligible(item, deps)?;
                measured = bytes(&item.absolute, true)?;
                let last = run.manifest.len() - 1;
                podcode_core::js::set(&mut run.manifest[last], "bytes", js_num(measured));
                run.save()?;
                check_before_removal(item, deps, &removal_protection)?;
                let checked = safe(&data_dir, &item.absolute)?;
                if identity(&data_dir, &item.absolute, &item.agent_id, item.kind)? != item.id {
                    return Err("The output directory was replaced.".into());
                }
                fs::rename(&item.absolute, &destination).map_err(|e| e.to_string())?; // same volume only
                let same = safe(&data_dir, &destination).is_ok_and(|moved| moved.is_dir() && same_file(&moved, &checked));
                if !same {
                    // Another local process can race a rename. Restore only through checked parents and
                    // never overwrite something that appeared at the original name in the meantime.
                    let restored = (|| -> Result<(), String> {
                        safe(&data_dir, destination.parent().unwrap_or(Path::new("/")))?;
                        safe(&data_dir, item.absolute.parent().unwrap_or(Path::new("/")))?;
                        match fs::symlink_metadata(&item.absolute) {
                            Ok(_) => return Err("The original name is occupied.".into()),
                            Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err.to_string()),
                            Err(_) => {}
                        }
                        fs::rename(&destination, &item.absolute).map_err(|e| e.to_string())
                    })();
                    if restored.is_err() {
                        quarantined = true;
                        return Err("Directory identity changed; retained in the backup for manual inspection.".into());
                    }
                    return Err("Directory identity changed; the move was rolled back.".into());
                }
            }
            Ok(measured)
        })();
        match attempt {
            Ok(measured) => {
                removed.push(json!({ "id": id, "bytes": js_num(measured) }));
                let index = entry.expect("a persisted entry");
                podcode_core::js::set(&mut run.manifest[index], "bytes", js_num(measured));
                run.outcome(index, if item.kind == Kind::Worktree { "removed" } else { "moved" }, None);
            }
            Err(reason) => {
                if let (Some(index), true) = (entry, persisted) {
                    run.outcome(index, if quarantined { "quarantined" } else { "skipped" }, Some(&reason));
                }
                skipped.push(json!({ "id": id, "reason": reason }));
            }
        }
    }
    json!({ "backupDir": run.backup_dir, "removed": removed, "skipped": skipped, "freedBytes": js_num(freed) })
}

#[cfg(unix)]
fn same_file(a: &fs::Metadata, b: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    a.dev() == b.dev() && a.ino() == b.ino()
}

#[cfg(not(unix))]
fn same_file(_a: &fs::Metadata, _b: &fs::Metadata) -> bool {
    false
}

/// POST /api/storage/backups/empty's work: only finished storage-cleanup backups go; other backups
/// and Git refs stay.
pub fn empty_backups(deps: &Deps) -> Result<Value, String> {
    let deps = canonical(deps)?;
    Ok(exclusive(&deps, || {
        let data_dir = resolve(&deps.data_dir);
        let backup_root = data_dir.join("backups");
        if !directory(&data_dir, &backup_root) {
            return json!({ "freedBytes": 0 });
        }
        let mut freed = 0.0;
        let Ok(entries) = sorted_dir(&backup_root) else { return json!({ "freedBytes": 0 }) };
        for entry in entries {
            let name = entry.file_name().to_string_lossy().into_owned();
            let file = backup_root.join(&name);
            if !is_backup_name(&name) || !entry.file_type().is_ok_and(|t| t.is_dir()) || !directory(&data_dir, &file) || !regular(&data_dir, &file.join("manifest.json")) {
                continue;
            }
            let attempt = || -> Result<f64, String> {
                let manifest: Value = serde_json::from_str(&fs::read_to_string(file.join("manifest.json")).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
                let Some(items) = manifest.get("items").and_then(Value::as_array).filter(|_| manifest.get("version").and_then(Value::as_f64) == Some(1.0) && manifest.get("kind") == Some(&json!("podcode-storage-cleanup"))) else { return Err("not a manifest".into()) };
                if items.iter().any(|item| falsy(item) || matches!(item.get("outcome").and_then(Value::as_str), Some("pending" | "quarantined"))) {
                    return Err("unfinished".into());
                }
                if (deps.projects)().iter().any(|p| *p == file || within(p, &file) || within(&file, p)) {
                    return Err("a project".into());
                }
                let measured = bytes(&file, false)?;
                safe(&data_dir, &file)?;
                fs::remove_dir_all(&file).map_err(|e| e.to_string())?; // child symlinks are unlinked, never traversed
                Ok(measured)
            };
            // Leave unreadable, malformed or changing backups for the user to inspect.
            if let Ok(measured) = attempt() {
                freed += measured;
            }
        }
        json!({ "freedBytes": js_num(freed) })
    }))
}

#[cfg(test)]
#[path = "cleanup_tests.rs"]
mod tests;
