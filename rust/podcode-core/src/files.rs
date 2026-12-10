//! R3 filesystem handlers matching server/workspace.ts, fileList.ts and projects.ts.
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};

pub const MAX_ENTRIES: usize = 2_000;
pub const MAX_FILE_BYTES: usize = 1024 * 1024;
pub const MAX_LISTED: usize = 20_000;
const MAX_DEPTH: usize = 12;
const HIDDEN_TREE: &[&str] = &[
    ".git",
    "node_modules",
    ".DS_Store",
    "dist",
    "build",
    ".next",
    "target",
    ".turbo",
    ".cache",
    "__pycache__",
    ".venv",
];
const WALK_SKIP: &[&str] = &[
    ".git",
    "node_modules",
    ".DS_Store",
    "dist",
    "build",
    "out",
    ".next",
    "target",
    ".turbo",
    ".cache",
    "__pycache__",
    ".venv",
    "venv",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}
impl ApiError {
    pub fn new(status: u16, message: impl Into<String>) -> Self {
        Self {
            status,
            message: message.into(),
        }
    }
    pub fn json(&self) -> Value {
        json!({"error":self.message})
    }
}
fn real(path: &Path) -> Result<PathBuf, ApiError> {
    fs::canonicalize(path).map_err(|_| ApiError::new(404, "That file no longer exists."))
}
pub fn resolve_inside(root: &Path, rel: &str) -> Result<(PathBuf, PathBuf), ApiError> {
    let base = real(root)?;
    let joined = base.join(if rel.is_empty() { "." } else { rel });
    let target = real(&joined)?;
    if target != base && !target.starts_with(&base) {
        return Err(ApiError::new(403, "That path is outside the workspace."));
    }
    Ok((base, target))
}
fn slash(p: &Path) -> String {
    p.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/")
}
fn relative(base: &Path, target: &Path) -> String {
    slash(target.strip_prefix(base).unwrap_or(target))
}
fn hidden(name: &str) -> bool {
    HIDDEN_TREE.contains(&name)
}

pub fn tree(root: &Path, rel: &str) -> Result<Value, ApiError> {
    let (base, dir) = resolve_inside(root, rel)?;
    if !fs::metadata(&dir)
        .map_err(|_| ApiError::new(404, "That file no longer exists."))?
        .is_dir()
    {
        return Err(ApiError::new(400, "That path is not a folder."));
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(&dir).map_err(|e| ApiError::new(400, e.to_string()))? {
        let entry = entry.map_err(|e| ApiError::new(400, e.to_string()))?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if hidden(&name) {
            continue;
        }
        let typ = entry
            .file_type()
            .map_err(|e| ApiError::new(400, e.to_string()))?;
        let dir = if typ.is_symlink() {
            fs::metadata(entry.path())
                .map(|m| m.is_dir())
                .unwrap_or(false)
        } else {
            typ.is_dir()
        };
        entries.push((
            name.clone(),
            json!({"name":name,"path":relative(&base,&entry.path()),"dir":dir}),
        ));
    }
    entries.sort_by(|(an, _), (bn, _)| an.cmp(bn));
    entries.truncate(MAX_ENTRIES);
    entries.sort_by(|(an, av), (bn, bv)| {
        bv["dir"]
            .as_bool()
            .unwrap_or(false)
            .cmp(&av["dir"].as_bool().unwrap_or(false))
            .then_with(|| an.to_lowercase().cmp(&bn.to_lowercase()))
    });
    Ok(json!({
        "root": slash(root),
        "path": relative(&base, &dir),
        "entries": entries.into_iter().take(MAX_ENTRIES).map(|x| x.1).collect::<Vec<_>>(),
    }))
}
fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8000).any(|b| *b == 0)
}
pub fn read_file(root: &Path, rel: &str) -> Result<Value, ApiError> {
    let (base, file) = resolve_inside(root, rel)?;
    let meta = fs::metadata(&file).map_err(|e| ApiError::new(404, e.to_string()))?;
    if !meta.is_file() {
        return Err(ApiError::new(400, "That path is not a file."));
    }
    let f = fs::File::open(&file).map_err(|e| ApiError::new(404, e.to_string()))?;
    let mut bytes = Vec::with_capacity((meta.len() as usize).min(MAX_FILE_BYTES));
    use std::io::Read;
    f.take(MAX_FILE_BYTES as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| ApiError::new(404, e.to_string()))?;
    let binary = looks_binary(&bytes);
    let text = if binary {
        String::new()
    } else {
        String::from_utf8_lossy(&bytes).into_owned()
    };
    Ok(
        json!({"path":relative(&base,&file),"size":meta.len(),"binary":binary,"truncated":meta.len()>MAX_FILE_BYTES as u64,"text":text}),
    )
}
fn mentionable(p: &str) -> bool {
    !p.is_empty() && !p.chars().any(char::is_whitespace)
}
fn capped(files: Vec<String>) -> Value {
    let files: Vec<String> = files.into_iter().filter(|p| mentionable(p)).collect();
    let truncated = files.len() > MAX_LISTED;
    json!({"files":files.into_iter().take(MAX_LISTED).collect::<Vec<_>>(),"truncated":truncated})
}
fn walk(root: &Path) -> Vec<String> {
    fn visit(root: &Path, dir: &Path, depth: usize, out: &mut Vec<String>) {
        if out.len() > MAX_LISTED || depth > MAX_DEPTH {
            return;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        let mut entries: Vec<_> = entries.filter_map(Result::ok).collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().to_string();
            if WALK_SKIP.contains(&name.as_str()) {
                continue;
            }
            let p = e.path();
            let Ok(t) = e.file_type() else { continue };
            if t.is_dir() {
                visit(root, &p, depth + 1, out);
            } else if t.is_file() {
                out.push(slash(p.strip_prefix(root).unwrap_or(&p)));
                if out.len() > MAX_LISTED {
                    return;
                }
            }
        }
    }
    let mut out = Vec::new();
    visit(root, root, 0, &mut out);
    out
}
fn is_git_repo(p: &Path) -> bool {
    p.ancestors().any(|a| a.join(".git").exists())
}
fn git_list(root: &Path) -> Result<String, ApiError> {
    let o = Command::new("git")
        .args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.hooksPath=/dev/null",
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ])
        .current_dir(root)
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .output()
        .map_err(|e| ApiError::new(400, e.to_string()))?;
    if !o.status.success() {
        return Err(ApiError::new(
            400,
            String::from_utf8_lossy(&o.stderr).trim().to_owned(),
        ));
    }
    Ok(String::from_utf8_lossy(&o.stdout).into_owned())
}
fn listed(root: &Path) -> (Value, bool) {
    if is_git_repo(root) {
        if let Ok(s) = git_list(root) {
            let mut seen = std::collections::HashSet::new();
            let files = s
                .split('\0')
                .filter(|p| !p.is_empty() && seen.insert(*p))
                .map(str::to_string)
                .collect();
            return (capped(files), true);
        }
    }
    let files = walk(root);
    let proved = files.iter().all(|p| {
        p.split('/')
            .all(|n| simple_name(n) && !n.bytes().any(|b| b.is_ascii_uppercase()))
    });
    (capped(files), proved)
}

pub fn list_files(root: &Path) -> Value {
    listed(root).0
}
pub fn list_files_proven(root: &Path) -> Option<Value> {
    let (value, proved) = listed(root);
    proved.then_some(value)
}

/// For other names the family forwards to TS's locale-aware collation. A byte sort must not
/// silently replace Intl.Collator (whose locale/version belongs to the running Node server).
pub fn simple_name(name: &str) -> bool {
    let var = |k: &str| std::env::var(k).ok().filter(|s| !s.is_empty());
    let locale = var("LC_ALL").or_else(|| var("LANG")).unwrap_or_default();
    // With no locale set at all, Node's ICU collates as en-US on macOS and Linux (ACH-379), so an
    // unset locale sorts as English; LC_COLLATE or LC_MESSAGES set alone could steer ICU, so not then.
    let unset = locale.is_empty() && var("LC_COLLATE").is_none() && var("LC_MESSAGES").is_none();
    let locale = locale.split('.').next().unwrap_or("");
    (unset
        || locale == "C"
        || locale == "POSIX"
        || locale == "en"
        || locale.starts_with("en_")
        || locale.starts_with("en-"))
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b' ')
}

/// Node's message for an fs error it words the same everywhere (`${code}: ${description},
/// ${syscall} '${path}'`): a missing path, a file where a folder was asked, or no permission. None
/// for any other error, whose words only Node knows (ACH-403).
pub fn node_fs_message(e: &std::io::Error, syscall: &str, path: &Path) -> Option<String> {
    let (code, description) = match e.kind() {
        std::io::ErrorKind::NotFound => ("ENOENT", "no such file or directory"),
        std::io::ErrorKind::NotADirectory => ("ENOTDIR", "not a directory"),
        std::io::ErrorKind::PermissionDenied => ("EACCES", "permission denied"),
        _ => return None,
    };
    Some(format!("{code}: {description}, {syscall} '{}'", path.display()))
}

/// The prefix of list_dirs' refusals that carry Node's own words (node_fs_message).
pub const NODE_WORDED_FOLDER: [&str; 3] = ["Cannot open that folder: ENOENT: ", "Cannot open that folder: ENOTDIR: ", "Cannot open that folder: EACCES: "];

pub fn list_dirs(input: &str, show_hidden: bool, home: &Path) -> Result<Value, ApiError> {
    let input = input.trim();
    let raw = if input == "~" {
        home.to_path_buf()
    } else if let Some(rest) = input.strip_prefix("~/") {
        home.join(rest)
    } else if input.is_empty() {
        home.to_path_buf()
    } else {
        PathBuf::from(input)
    };
    let dir = absolute(&raw);
    let markers = [
        ".git",
        "package.json",
        "pyproject.toml",
        "Cargo.toml",
        "go.mod",
        "Package.swift",
        "Gemfile",
        "pom.xml",
    ];
    let entries = fs::read_dir(&dir).map_err(|e| {
        let words = node_fs_message(&e, "scandir", &dir).unwrap_or_else(|| e.to_string());
        ApiError::new(400, format!("Cannot open that folder: {words}"))
    })?;
    let mut dirs = Vec::new();
    for item in entries {
        let e = item.map_err(|e| ApiError::new(400, format!("Cannot open that folder: {e}")))?;
        let name = e.file_name().to_string_lossy().into_owned();
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let t = e
            .file_type()
            .map_err(|e| ApiError::new(400, format!("Cannot open that folder: {e}")))?;
        if !(t.is_dir() || t.is_symlink()) {
            continue;
        }
        let p = e.path();
        if fs::metadata(&p).map(|m| m.is_dir()).unwrap_or(false) {
            let marker = markers.iter().any(|m| p.join(m).exists());
            dirs.push((
                name.clone(),
                json!({"name":name,"path":p,"isProject":marker}),
            ));
        }
    }
    dirs.sort_by(|a, b| a.0.cmp(&b.0));
    dirs.sort_by_key(|a| a.0.to_lowercase());
    let parent = dir.parent().map(|p| json!(p)).unwrap_or(Value::Null);
    Ok(json!({"path":dir,"parent":parent,"dirs":dirs.into_iter().map(|x|x.1).collect::<Vec<_>>()}))
}
pub fn absolute(input: &Path) -> PathBuf {
    let full = if input.is_absolute() {
        input.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(input)
    };
    let mut out = PathBuf::new();
    for part in full.components() {
        match part {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

pub fn mkdir(input: &str, home: &Path) -> Result<Value, ApiError> {
    if input.is_empty() {
        return Err(ApiError::new(400, "Folder path is empty."));
    }
    let input = input.trim();
    let expanded = if input == "~" {
        home.to_path_buf()
    } else if let Some(rest) = input.strip_prefix("~/") {
        home.join(rest)
    } else {
        PathBuf::from(input)
    };
    let full = absolute(&expanded);
    fs::create_dir_all(&full)
        .map_err(|e| ApiError::new(400, format!("Cannot create {}: {e}", full.display())))?;
    Ok(json!({"path":full}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, process::Command};
    use tempfile::tempdir;
    fn git(d: &Path, a: &[&str]) {
        let s = Command::new("git")
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@x",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(a)
            .current_dir(d)
            .status()
            .unwrap();
        assert!(s.success());
    }
    #[test]
    fn file_tree_hidden_sort_and_types() {
        let d = tempdir().unwrap();
        fs::create_dir_all(d.path().join("b")).unwrap();
        fs::write(d.path().join("a"), "a").unwrap();
        fs::create_dir_all(d.path().join(".git")).unwrap();
        let v = tree(d.path(), "").unwrap();
        assert_eq!(v["entries"].as_array().unwrap().len(), 2);
        assert_eq!(v["entries"][0]["name"], "b");
        assert_eq!(v["entries"][0]["dir"], true);
    }
    #[test]
    fn read_file_bounds_binary_missing_and_escape() {
        let d = tempdir().unwrap();
        let root = d.path().join("workspace");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("a"), [0, 1, 2]).unwrap();
        fs::write(root.join("big"), vec![b'a'; MAX_FILE_BYTES + 1]).unwrap();
        fs::write(d.path().join("outside"), "no").unwrap();
        assert_eq!(read_file(&root, "a").unwrap()["binary"], true);
        assert_eq!(read_file(&root, "big").unwrap()["truncated"], true);
        assert_eq!(read_file(&root, "missing").unwrap_err().status, 404);
        assert_eq!(read_file(&root, "../outside").unwrap_err().status, 403);
        // A symlink out of the root is refused too. Unix only: Windows symlinks need a privilege (ACH-321).
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(d.path().join("outside"), root.join("link")).unwrap();
            assert_eq!(read_file(&root, "link").unwrap_err().status, 403);
        }
    }
    #[test]
    fn mkdir_and_list_dirs_expand_home_and_markers() {
        let d = tempdir().unwrap();
        let home = d.path().join("home");
        fs::create_dir_all(home.join("zproj")).unwrap();
        fs::write(home.join("zproj/Cargo.toml"), "").unwrap();
        fs::create_dir_all(home.join(".hidden")).unwrap();
        let listing = list_dirs("~", false, &home).unwrap();
        assert_eq!(listing["dirs"].as_array().unwrap().len(), 1);
        assert_eq!(listing["dirs"][0]["isProject"], true);
        let made = mkdir("~/new/sub", &home).unwrap();
        assert!(PathBuf::from(made["path"].as_str().unwrap()).is_dir());
        assert_eq!(
            mkdir("", &home).unwrap_err().message,
            "Folder path is empty."
        );
    }

    #[test]
    fn list_files_uses_git_view_then_walk_fallback() {
        let d = tempdir().unwrap();
        fs::create_dir_all(d.path().join("src")).unwrap();
        fs::write(d.path().join("src/a.ts"), "a\n").unwrap();
        fs::write(d.path().join("space name.ts"), "x").unwrap();
        let walk = list_files(d.path());
        assert_eq!(walk["files"], json!(["src/a.ts"]));
        git(d.path(), &["init", "-q", "-b", "main"]);
        git(d.path(), &["add", "src/a.ts", "space name.ts"]);
        git(d.path(), &["commit", "-qm", "files"]);
        fs::write(d.path().join("new.ts"), "new\n").unwrap();
        let indexed = list_files(d.path());
        assert_eq!(indexed["files"], json!(["new.ts", "src/a.ts"]));
    }
    #[test]
    fn git_status_and_diff_are_read_only_shape() {
        let d = tempdir().unwrap();
        git(d.path(), &["init", "-q", "-b", "main"]);
        fs::write(d.path().join("a"), "x\n").unwrap();
        git(d.path(), &["add", "a"]);
        git(d.path(), &["commit", "-qm", "base"]);
        fs::write(d.path().join("a"), "x\ny\n").unwrap();
        let status = super::super::git::git_status(d.path(), None);
        assert_eq!(status["branch"], "main");
        let diff = super::super::git::git_diff(d.path(), "a").unwrap();
        assert!(diff["diff"].as_str().unwrap().contains("+y"));
    }
}
