//! server/work.ts `mergeVersion` (ACH-567): a project's local change detector for the idle issue-link
//! refresh. It reads the files Git moves when HEAD, the default branch or its reflog changes, and runs
//! no Git command, so a tick with nothing new costs a few stats.

use super::text::real_or_self;
use std::path::{Path, PathBuf};

/// What a file's stat says of it: who it is, how long, and when it was written and changed.
fn stamp(file: &Path) -> String {
    let Ok(meta) = std::fs::metadata(file) else { return format!("{}:none", file.display()) };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!("{}:{}:{}:{}.{}:{}.{}", file.display(), meta.ino(), meta.size(), meta.mtime(), meta.mtime_nsec(), meta.ctime(), meta.ctime_nsec())
    }
    #[cfg(not(unix))]
    {
        let written = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or_default();
        format!("{}:{}:{}", file.display(), meta.len(), written)
    }
}

/// The branch a `ref: <prefix><branch>` file points at, or nothing.
fn pointed(file: &Path, prefix: &str) -> Option<String> {
    let text = std::fs::read_to_string(file).ok()?;
    let branch = text.trim().strip_prefix("ref: ")?.strip_prefix(prefix)?;
    (!branch.is_empty()).then(|| branch.to_string())
}

/// The version of the project's merge evidence: the same text while HEAD, origin's HEAD, the packed
/// refs and the candidate default branches' refs and reflogs are untouched. `default_branch` is the
/// one the last view found. The project's folder may be a subfolder of the checkout, a linked
/// worktree, or a link to either.
pub fn merge_version(project_path: &str, default_branch: Option<&str>) -> String {
    // Projects may be registered at a Git subfolder; Git itself walks parents too.
    let start = real_or_self(Path::new(project_path));
    let root = start.ancestors().find(|folder| folder.join(".git").exists()).map(Path::to_path_buf).unwrap_or_else(|| start.clone());
    let mut git_dir = root.join(".git");
    // A linked worktree's .git is a file naming its own folder under the main checkout's.
    if git_dir.is_file() {
        if let Some(to) = std::fs::read_to_string(&git_dir).ok().and_then(|text| text.lines().find_map(|line| line.strip_prefix("gitdir: ").map(|p| p.trim().to_string()))) {
            git_dir = root.join(to);
        }
    }
    // Missing repositories are noticed when HEAD appears.
    if let Ok(real) = std::fs::canonicalize(&git_dir) { git_dir = real; }
    let common = match std::fs::read_to_string(git_dir.join("commondir")) {
        Ok(to) => { let joined = git_dir.join(to.trim()); std::fs::canonicalize(&joined).unwrap_or(joined) }
        Err(_) => git_dir.clone(),
    };
    let origin_head = common.join("refs").join("remotes").join("origin").join("HEAD");
    let mut branches: Vec<String> = ["main", "master"].into_iter().map(str::to_string)
        .chain(default_branch.filter(|b| !b.is_empty()).map(str::to_string))
        .chain(pointed(&git_dir.join("HEAD"), "refs/heads/"))
        .chain(pointed(&origin_head, "refs/remotes/origin/"))
        .collect();
    branches.sort();
    branches.dedup();
    let mut files: Vec<PathBuf> = vec![git_dir.join("HEAD"), common.join("HEAD"), origin_head, common.join("packed-refs")];
    for branch in &branches {
        files.push(common.join("refs").join("heads").join(branch));
        files.push(common.join("logs").join("refs").join("heads").join(branch));
    }
    files.iter().map(|file| stamp(file)).collect::<Vec<_>>().join("\n")
}
